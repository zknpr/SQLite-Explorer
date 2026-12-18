import './vscode_mock_setup';
import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as vscode from 'vscode';
import { exportTableCommand, writeCellFile, writeQueryResultFile } from '../../src/tableExporter';
import { DocumentRegistry } from '../../src/documentRegistry';
import type { DatabaseDocument } from '../../src/databaseModel';
import { createDatabaseEngine, type WasmDatabaseEngine } from '../../src/core/sqlite-db';
import { NO_FILE_SYMLINKS } from './helpers/symlinks';

/** Device and file number of what a path leads to. */
function identity(file: string) {
    const stats = fs.statSync(file, { bigint: true });
    return `${stats.dev}:${stats.ino}`;
}

/** What an open document records of the folder it was opened from (`openedFolderLooks`). */
function looks(folder: string) {
    const stats = fs.statSync(folder, { bigint: true });
    return { id: `${stats.dev}:${stats.ino}`, mode: stats.mode, gid: stats.gid };
}

it('replaces query exports atomically and preserves an existing file after a failed rename', async () => {
    const confirmation = mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/query-export-'));
    const file = path.join(directory, 'result.csv');
    const rename = fs.promises.rename;
    try {
        fs.writeFileSync(file, 'old');
        await writeQueryResultFile(vscode.Uri.file(file), 'first');
        assert.equal(fs.readFileSync(file, 'utf8'), 'first');
        fs.promises.rename = async () => { throw new Error('simulated rename failure'); };
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(file), 'second'), /simulated rename failure/);
        assert.equal(fs.readFileSync(file, 'utf8'), 'first');
        assert.deepEqual(fs.readdirSync(directory), ['result.csv']);
    } finally { confirmation.mock.restore(); fs.promises.rename = rename; fs.rmSync(directory, { recursive: true, force: true }); }
});

it('does not replace query output when the user declines the explicit confirmation', async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/query-export-confirm-'));
    const file = path.join(directory, 'result.csv');
    fs.writeFileSync(file, 'keep this');
    const confirmation = mock.method(vscode.window, 'showWarningMessage', async () => undefined);
    try {
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(file), 'replacement'), vscode.CancellationError);
        assert.equal(fs.readFileSync(file, 'utf8'), 'keep this');
    } finally { confirmation.mock.restore(); fs.rmSync(directory, { recursive: true, force: true }); }
});

it('refuses an open database or an alias as the query export destination', { skip: NO_FILE_SYMLINKS }, async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/query-destination-'));
    const file = path.join(directory, 'database.db'), alias = path.join(directory, 'alias.csv');
    fs.writeFileSync(file, 'database bytes'); fs.symlinkSync(file, alias);
    const uri = vscode.Uri.file(file);
    DocumentRegistry.set('query-export-destination', { uri } as DatabaseDocument);
    try {
        await assert.rejects(writeQueryResultFile(uri, 'csv'), /open database/);
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(alias), 'csv'), /aliases an open database/);
        assert.equal(fs.readFileSync(file, 'utf8'), 'database bytes');
    } finally { DocumentRegistry.delete('query-export-destination'); fs.rmSync(directory, { recursive: true, force: true }); }
});

for (const suffix of ['-wal', '-shm', '-journal']) {
    for (const kind of ['query', 'cell']) {
        it(`refuses a missing ${suffix} destination through directory aliases for ${kind} exports`, { skip: NO_FILE_SYMLINKS }, async () => {
            fs.mkdirSync('.tmp', { recursive: true });
            const directory = fs.mkdtempSync(path.resolve('.tmp/export-sidecar-'));
            const real = path.join(directory, 'real'), alias = path.join(directory, 'alias');
            fs.mkdirSync(real);
            fs.symlinkSync(real, alias, 'junction');
            // An inert registry fixture exercises destination admission without
            // opening or modifying an actual SQLite database or journal.
            fs.writeFileSync(path.join(real, 'open.db'), 'registry fixture');
            const exportTo = (file: string) => kind === 'query'
                ? writeQueryResultFile(vscode.Uri.file(file), 'value\r\n7')
                : writeCellFile(vscode.Uri.file(file), Uint8Array.of(0, 255));
            try {
                for (const [registered, destination] of [[real, alias], [alias, real]]) {
                    DocumentRegistry.set('export-sidecar', { uri: vscode.Uri.file(path.join(registered, 'open.db')) } as DatabaseDocument);
                    await assert.rejects(exportTo(path.join(destination, `open.db${suffix}`)), /open database.*journal/);
                    assert.deepEqual(fs.readdirSync(real), ['open.db']);
                }
                const databaseAlias = path.join(directory, 'shortcut.db');
                fs.symlinkSync(path.join(real, 'open.db'), databaseAlias);
                DocumentRegistry.set('export-sidecar', { uri: vscode.Uri.file(databaseAlias) } as DatabaseDocument);
                await assert.rejects(exportTo(path.join(alias, `open.db${suffix}`)), /open database.*journal/);
                await exportTo(path.join(alias, 'safe-output.txt'));
                assert.ok(fs.existsSync(path.join(real, 'safe-output.txt')), 'unrelated absent destinations stay usable');
            } finally {
                DocumentRegistry.delete('export-sidecar');
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });
    }
}

it('pins a missing export leaf to its canonical parent before an alias is retargeted', async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/export-parent-'));
    const original = path.join(directory, 'original'), other = path.join(directory, 'other');
    const alias = path.join(directory, 'alias');
    fs.mkdirSync(original); fs.mkdirSync(other); fs.symlinkSync(original, alias, 'junction');
    const rename = fs.promises.rename;
    const replacement = mock.method(fs.promises, 'rename', async (source: fs.PathLike, destination: fs.PathLike) => {
        fs.unlinkSync(alias);
        fs.symlinkSync(other, alias, 'junction');
        await rename(source, destination);
    });
    try {
        await writeQueryResultFile(vscode.Uri.file(path.join(alias, 'result.csv')), 'original destination');
        assert.equal(fs.readFileSync(path.join(original, 'result.csv'), 'utf8'), 'original destination');
        assert.deepEqual(fs.readdirSync(other), []);
        assert.deepEqual(fs.readdirSync(original), ['result.csv']);
    } finally { replacement.mock.restore(); fs.rmSync(directory, { recursive: true, force: true }); }
});

const linkedDetail = (chosen: string, replaced: string) =>
    `The chosen name leads to another file, which will be replaced:\n${replaced}\n\nChosen name: ${chosen}`;

for (const kind of ['query', 'cell']) {
    it(`names the file a linked destination leads to before a ${kind} export replaces it`, { skip: NO_FILE_SYMLINKS }, async () => {
        fs.mkdirSync('.tmp', { recursive: true });
        const directory = fs.mkdtempSync(path.resolve('.tmp/export-linked-name-'));
        const elsewhere = path.join(directory, 'elsewhere'), real = path.join(directory, 'real');
        fs.mkdirSync(elsewhere); fs.mkdirSync(real);
        const target = path.join(elsewhere, 'kept.txt'), link = path.join(directory, 'offered.txt');
        const plain = path.join(directory, 'plain.txt'), alias = path.join(directory, 'alias');
        fs.writeFileSync(target, 'original'); fs.symlinkSync(target, link);
        fs.writeFileSync(plain, 'original'); fs.writeFileSync(path.join(real, 'inner.txt'), 'original');
        fs.symlinkSync(real, alias, 'junction');
        const exportTo = (file: string) => kind === 'query'
            ? writeQueryResultFile(vscode.Uri.file(file), 'replacement')
            : writeCellFile(vscode.Uri.file(file), Buffer.from('replacement'));
        let answer: string | undefined;
        const warning = mock.method(vscode.window, 'showWarningMessage', async (): Promise<string | undefined> => answer);
        try {
            await assert.rejects(exportTo(link), vscode.CancellationError);
            assert.deepEqual(warning.mock.calls[0].arguments, [
                'Replace the existing file?',
                { modal: true, detail: linkedDetail(vscode.Uri.file(link).fsPath, fs.realpathSync.native(target)) },
                'Replace'
            ]);
            assert.equal(fs.readFileSync(target, 'utf8'), 'original');
            answer = 'Replace';
            await exportTo(link);
            assert.equal(fs.readFileSync(target, 'utf8'), 'replacement');
            assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
            // A link to another file in the same folder is named too.
            const sibling = path.join(directory, 'sibling.txt'), beside = path.join(directory, 'beside.txt');
            fs.writeFileSync(sibling, 'original'); fs.symlinkSync(sibling, beside);
            answer = undefined;
            await assert.rejects(exportTo(beside), vscode.CancellationError);
            assert.deepEqual(warning.mock.calls.at(-1)!.arguments[1], {
                modal: true, detail: linkedDetail(vscode.Uri.file(beside).fsPath, fs.realpathSync.native(sibling))
            });
            assert.equal(fs.readFileSync(sibling, 'utf8'), 'original');
            answer = 'Replace';
            // Control: a file of its own, also one reached through a linked folder, gets the prompt with its own name.
            for (const file of [plain, path.join(alias, 'inner.txt')]) {
                await exportTo(file);
                assert.deepEqual(warning.mock.calls.at(-1)!.arguments, [
                    'Replace the existing file?', { modal: true, detail: vscode.Uri.file(file).fsPath }, 'Replace'
                ]);
                assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
            }
            assert.deepEqual(fs.readdirSync(elsewhere), ['kept.txt']);
        } finally { warning.mock.restore(); fs.rmSync(directory, { recursive: true, force: true }); }
    });
}

it('names the file a linked destination leads to before a table export replaces it', { skip: NO_FILE_SYMLINKS }, async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/table-export-linked-name-'));
    const elsewhere = path.join(directory, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const target = path.join(elsewhere, 'kept.csv'), link = path.join(directory, 't.csv');
    const plain = path.join(directory, 'plain.csv'), file = path.join(directory, 'open.db');
    fs.writeFileSync(target, 'original'); fs.symlinkSync(target, link); fs.writeFileSync(plain, 'original');
    const opened = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
    const operations = opened.operations!;
    await operations.executeQuery("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('row')");
    await operations.writeToFile(file);
    const uri = vscode.Uri.file(file);
    DocumentRegistry.set('table-export-linked-name', { uri, databaseOperations: operations } as unknown as DatabaseDocument);
    let destination = '';
    const dialog = mock.method(vscode.window, 'showSaveDialog', async () => vscode.Uri.file(destination));
    let answer: string | undefined;
    const warning = mock.method(vscode.window, 'showWarningMessage', async (): Promise<string | undefined> => answer);
    const exportTo = (chosen: string) => {
        destination = chosen;
        return exportTableCommand({} as any, undefined,
            { table: 't', uri: uri.toString() }, ['v'], undefined, undefined, { format: 'csv' });
    };
    try {
        assert.deepEqual(await exportTo(link), { success: false, cancelled: true });
        assert.deepEqual(warning.mock.calls[0].arguments, [
            'Replace the existing file?',
            { modal: true, detail: linkedDetail(vscode.Uri.file(link).fsPath, fs.realpathSync.native(target)) },
            'Replace'
        ]);
        assert.equal(fs.readFileSync(target, 'utf8'), 'original');
        answer = 'Replace';
        assert.equal((await exportTo(link)).success, true);
        assert.equal(fs.readFileSync(target, 'utf8'), 'v\nrow');
        assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
        // Control: a file of its own gets the prompt with its own name.
        assert.equal((await exportTo(plain)).success, true);
        assert.deepEqual(warning.mock.calls.at(-1)!.arguments, [
            'Replace the existing file?', { modal: true, detail: vscode.Uri.file(plain).fsPath }, 'Replace'
        ]);
        assert.equal(fs.readFileSync(plain, 'utf8'), 'v\nrow');
    } finally {
        warning.mock.restore(); dialog.mock.restore();
        DocumentRegistry.delete('table-export-linked-name');
        (operations as WasmDatabaseEngine).shutdown();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

for (const kind of ['query', 'cell']) {
    it(`refuses a ${kind} export into the folder of an open database once that folder leads to another one`, { skip: NO_FILE_SYMLINKS }, async () => {
        fs.mkdirSync('.tmp', { recursive: true });
        const directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve('.tmp/export-database-folder-')));
        const folder = path.join(directory, 'project'), elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(folder); fs.mkdirSync(elsewhere);
        fs.writeFileSync(path.join(folder, 'open.db'), 'registry fixture');
        fs.writeFileSync(path.join(folder, 'kept.txt'), 'original'); fs.writeFileSync(path.join(elsewhere, 'kept.txt'), 'original');
        // Other accounts may add to the folder at the path of the database's.
        fs.chmodSync(elsewhere, 0o777);
        DocumentRegistry.set('export-database-folder', {
            uri: vscode.Uri.file(path.join(folder, 'open.db')),
            openedFrom: { file: identity(path.join(folder, 'open.db')), folder: identity(folder) }
        } as unknown as DatabaseDocument);
        const exportTo = (file: string) => kind === 'query'
            ? writeQueryResultFile(vscode.Uri.file(file), 'replacement')
            : writeCellFile(vscode.Uri.file(file), Buffer.from('replacement'));
        const warning = mock.method(vscode.window, 'showWarningMessage', async (): Promise<string | undefined> => 'Replace');
        try {
            // Control: while the folder is the one the database was opened from, exports beside it work.
            await exportTo(path.join(folder, 'kept.txt'));
            await exportTo(path.join(folder, 'new.txt'));
            assert.equal(fs.readFileSync(path.join(folder, 'kept.txt'), 'utf8'), 'replacement');
            assert.equal(fs.readFileSync(path.join(folder, 'new.txt'), 'utf8'), 'replacement');
            assert.equal(warning.mock.callCount(), 1);
            fs.renameSync(folder, path.join(directory, 'moved'));
            fs.symlinkSync(elsewhere, folder, 'junction');
            for (const name of ['kept.txt', 'new.txt']) {
                await assert.rejects(exportTo(path.join(folder, name)), /than when the database was opened/);
            }
            assert.equal(warning.mock.callCount(), 1);
            assert.deepEqual(fs.readdirSync(elsewhere), ['kept.txt']);
            assert.equal(fs.readFileSync(path.join(elsewhere, 'kept.txt'), 'utf8'), 'original');
            // Control: a folder in its place that only this account can change is written to.
            if (process.platform !== 'win32') {
                fs.chmodSync(elsewhere, 0o755);
                await exportTo(path.join(folder, 'new.txt'));
                assert.equal(fs.readFileSync(path.join(elsewhere, 'new.txt'), 'utf8'), 'replacement');
            }
            // Control: a folder no open database came from is not affected.
            await exportTo(path.join(directory, 'other.txt'));
            assert.equal(fs.readFileSync(path.join(directory, 'other.txt'), 'utf8'), 'replacement');
        } finally {
            warning.mock.restore();
            DocumentRegistry.delete('export-database-folder');
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
}

for (const [opened, wider] of [[0o750, [0o755, 0o751, 0o770, 0o777]], [0o770, [0o775, 0o771, 0o777]]] as const) {
    it(`exports into the folder (${opened.toString(8)}) of an open database where one of this account's own that lets others no further in is at its path`, { skip: process.platform === 'win32' }, async () => {
        fs.mkdirSync('.tmp', { recursive: true });
        const directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve('.tmp/export-folder-place-')));
        const folder = path.join(directory, 'build');
        let moves = 0;
        // As a build that moves its output folder aside and makes it again.
        const makeAgain = (mode: number) => {
            fs.renameSync(folder, path.join(directory, `old-${++moves}`));
            fs.mkdirSync(folder);
            fs.chmodSync(folder, mode);
        };
        fs.mkdirSync(folder); fs.chmodSync(folder, opened);
        fs.writeFileSync(path.join(folder, 'open.db'), 'registry fixture');
        DocumentRegistry.set('export-folder-place', {
            uri: vscode.Uri.file(path.join(folder, 'open.db')),
            openedFrom: { file: identity(path.join(folder, 'open.db')), folder: identity(folder) },
            openedFolderLooks: looks(folder)
        } as unknown as DatabaseDocument);
        // Other accounts may rename what is in the folder above.
        fs.chmodSync(directory, 0o777);
        const exportTo = (name: string) => writeQueryResultFile(vscode.Uri.file(path.join(folder, name)), 'rows');
        const refused = async (why: string) => {
            await assert.rejects(exportTo('refused.csv'), /than when the database was opened/, why);
            assert.deepEqual(fs.readdirSync(folder), [], why);
        };
        try {
            // Made again as it was: written.
            makeAgain(opened);
            await exportTo('made-again.csv');
            assert.equal(fs.readFileSync(path.join(folder, 'made-again.csv'), 'utf8'), 'rows');
            // Made again with a right for its group or for everyone that the one opened did not give: refused.
            for (const mode of wider) {
                makeAgain(mode);
                await refused(mode.toString(8));
            }
            // Made again as it was, with another group its mode lets in: refused.
            const another = process.getgroups!().find(group => group !== fs.statSync(directory).gid);
            if (another !== undefined) {
                makeAgain(opened);
                fs.chownSync(folder, process.getuid!(), another);
                await refused('group');
            }
            // Made again as it was, with an entry that lets others add to it: refused.
            if (process.platform === 'darwin') {
                makeAgain(opened);
                execFileSync('/bin/chmod', ['+a', 'everyone allow add_file', folder]);
                await refused('entry');
            }
            // Made again as it was, on a volume whose owners and modes a server keeps (another kind of volume
            // than the system's own on macOS, than the kernel's own local ones on Linux): refused.
            makeAgain(opened);
            const statfs = fs.statfsSync;
            const system = statfs('/').type;
            const served = mock.method(fs, 'statfsSync', ((at: fs.PathLike, ...rest: unknown[]) => {
                const answer = (statfs as (...args: unknown[]) => fs.StatsFs)(at, ...rest);
                const where = String(at);
                return where.startsWith(directory) || where.startsWith('/.vol/') || where.startsWith('/proc/')
                    ? { ...answer, type: process.platform === 'linux' ? 0xFE534D42 : system + 1 }
                    : answer;
            }) as typeof fs.statfsSync);
            try {
                await refused('served');
            } finally {
                served.mock.restore();
            }
            // Made again as it was, where the folder replaced was on another volume: refused.
            const first = path.join(directory, 'old-1'), recorded = looks(first);
            DocumentRegistry.set('export-folder-place', {
                uri: vscode.Uri.file(path.join(folder, 'open.db')),
                openedFrom: { file: identity(path.join(first, 'open.db')), folder: recorded.id },
                openedFolderLooks: { ...recorded, id: `${BigInt(recorded.id.split(':')[0]) + 1n}:${recorded.id.split(':')[1]}` }
            } as unknown as DatabaseDocument);
            await refused('device');
            // Control: a folder above that only this account can change leaves it as before.
            fs.chmodSync(directory, 0o755);
            makeAgain(0o755);
            await exportTo('closed-above.csv');
            assert.equal(fs.readFileSync(path.join(folder, 'closed-above.csv'), 'utf8'), 'rows');
        } finally {
            fs.chmodSync(directory, 0o755);
            DocumentRegistry.delete('export-folder-place');
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
}

it('refuses an export folder whose lookups disagree when open databases are compared with it', async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve('.tmp/export-folder-lookups-')));
    const folder = path.join(directory, 'out'), other = path.join(directory, 'other');
    fs.mkdirSync(folder); fs.mkdirSync(other);
    // Other accounts may rename in the folder that holds them.
    fs.chmodSync(directory, 0o777);
    DocumentRegistry.set('export-folder-lookups', {
        uri: vscode.Uri.file(path.join(folder, 'open.db')), openedFrom: { file: '0:0', folder: identity(folder) }
    } as unknown as DatabaseDocument);
    const statSync = fs.statSync;
    let first = true;
    // The first lookup of the export folder finds the other folder; the lookups after it find the folder again.
    const lookups = mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
        if (first && String(args[0]) === folder) { first = false; args[0] = other; }
        return statSync.apply(fs, args);
    });
    try {
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(path.join(folder, 'new.txt')), 'x'), /than when the database was opened/);
        assert.deepEqual(fs.readdirSync(folder), []);
        // Control: with every lookup finding the folder, the export writes.
        await writeQueryResultFile(vscode.Uri.file(path.join(folder, 'new.txt')), 'x');
        assert.equal(fs.readFileSync(path.join(folder, 'new.txt'), 'utf8'), 'x');
    } finally {
        lookups.mock.restore();
        DocumentRegistry.delete('export-folder-lookups');
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

it('refuses an export into the folder named in an open database\'s path when lookups of that folder disagree', { skip: NO_FILE_SYMLINKS }, async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve('.tmp/export-named-folder-')));
    const real = path.join(directory, 'real'), other = path.join(directory, 'other'), link = path.join(directory, 'db');
    fs.mkdirSync(real); fs.mkdirSync(other);
    fs.symlinkSync(other, link, 'junction');
    // Other accounts may rename in the folder that holds them.
    fs.chmodSync(directory, 0o777);
    DocumentRegistry.set('export-named-folder', {
        uri: vscode.Uri.file(path.join(link, 'open.db')), openedFrom: { file: '0:0', folder: identity(real) }
    } as unknown as DatabaseDocument);
    const statSync = fs.statSync;
    let lookups = 0;
    // The second lookup of the named folder finds the folder the database was read from.
    const stats = mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
        if (String(args[0]) === link && ++lookups === 2) { fs.unlinkSync(link); fs.symlinkSync(real, link, 'junction'); }
        return statSync.apply(fs, args);
    });
    try {
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(path.join(link, 'new.csv')), 'x'), /than when the database was opened/);
        assert.deepEqual(fs.readdirSync(other), []);
    } finally {
        stats.mock.restore();
        DocumentRegistry.delete('export-named-folder');
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

for (const kind of ['query', 'cell']) {
    it(`refuses a ${kind} export whose file is not in the folder its path leads to`, { skip: NO_FILE_SYMLINKS }, async () => {
        fs.mkdirSync('.tmp', { recursive: true });
        const directory = fs.realpathSync.native(fs.mkdtempSync(path.resolve('.tmp/export-made-folder-')));
        const folder = path.join(directory, 'out'), elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(folder); fs.mkdirSync(elsewhere);
        fs.writeFileSync(path.join(elsewhere, 'kept.txt'), 'original');
        const exportTo = (file: string) => kind === 'query'
            ? writeQueryResultFile(vscode.Uri.file(file), 'replacement')
            : writeCellFile(vscode.Uri.file(file), Buffer.from('replacement'));
        const createWriteStream = fs.createWriteStream;
        let beforeMade = () => {};
        let whenOpen = () => {};
        const made = mock.method(fs, 'createWriteStream', (...args: Parameters<typeof fs.createWriteStream>) => {
            beforeMade();
            const stream = createWriteStream.apply(fs, args);
            const opened = whenOpen;
            whenOpen = () => {};
            stream.once('open', () => opened());
            return stream;
        });
        try {
            // Refused; neither folder keeps a file.
            beforeMade = () => {
                beforeMade = () => {};
                fs.renameSync(folder, path.join(directory, 'moved'));
                fs.symlinkSync(elsewhere, folder, 'junction');
            };
            await assert.rejects(exportTo(path.join(folder, 'new.txt')), /changed during the export/);
            assert.deepEqual(fs.readdirSync(elsewhere), ['kept.txt']);
            assert.deepEqual(fs.readdirSync(path.join(directory, 'moved')), []);
            fs.unlinkSync(folder);
            fs.renameSync(path.join(directory, 'moved'), folder);
            // Refused again; new.txt is in neither folder.
            beforeMade = () => {
                beforeMade = () => {};
                fs.renameSync(folder, path.join(directory, 'moved'));
                fs.symlinkSync(elsewhere, folder, 'junction');
            };
            whenOpen = () => { fs.unlinkSync(folder); fs.renameSync(path.join(directory, 'moved'), folder); };
            await assert.rejects(exportTo(path.join(folder, 'new.txt')), /changed during the export/);
            assert.ok(!fs.readdirSync(elsewhere).includes('new.txt'));
            assert.deepEqual(fs.readdirSync(folder), []);
            for (const name of fs.readdirSync(elsewhere)) if (name !== 'kept.txt') fs.unlinkSync(path.join(elsewhere, name));
            // A replacement: refused before any file is made.
            fs.writeFileSync(path.join(folder, 'kept.txt'), 'kept');
            const confirm = mock.method(vscode.window, 'showWarningMessage', async () => {
                fs.renameSync(folder, path.join(directory, 'moved'));
                fs.symlinkSync(elsewhere, folder, 'junction');
                return 'Replace';
            });
            const calls = made.mock.callCount();
            try {
                await assert.rejects(exportTo(path.join(folder, 'kept.txt')), /changed during the export/);
            } finally { confirm.mock.restore(); }
            assert.equal(made.mock.callCount(), calls);
            assert.equal(fs.readFileSync(path.join(elsewhere, 'kept.txt'), 'utf8'), 'original');
            fs.unlinkSync(path.join(directory, 'moved', 'kept.txt'));
            // Control: a folder that stays where it was gets the file.
            await exportTo(path.join(directory, 'moved', 'new.txt'));
            assert.equal(fs.readFileSync(path.join(directory, 'moved', 'new.txt'), 'utf8'), 'replacement');
        } finally {
            made.mock.restore();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
}

it('names the file an export replaces when the chosen name now leads to another file', { skip: NO_FILE_SYMLINKS }, async () => {
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/export-changed-name-'));
    const elsewhere = path.join(directory, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const target = path.join(elsewhere, 'kept.txt'), link = path.join(directory, 'offered.txt');
    const plain = path.join(directory, 'plain.txt');
    fs.writeFileSync(target, 'original'); fs.symlinkSync(target, link); fs.writeFileSync(plain, 'original');
    const lstat = fs.promises.lstat;
    // The link becomes a second name of the file it led to.
    const exchange = mock.method(fs.promises, 'lstat', async (...args: Parameters<typeof fs.promises.lstat>) => {
        if (String(args[0]) === link && fs.lstatSync(link).isSymbolicLink()) {
            fs.unlinkSync(link);
            fs.linkSync(target, link);
        }
        return lstat(...args);
    });
    const warning = mock.method(vscode.window, 'showWarningMessage', async (): Promise<string | undefined> => undefined);
    try {
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(link), 'replacement'), vscode.CancellationError);
        assert.deepEqual(warning.mock.calls[0].arguments[1], {
            modal: true, detail: linkedDetail(vscode.Uri.file(link).fsPath, fs.realpathSync.native(target))
        });
        assert.equal(fs.readFileSync(target, 'utf8'), 'original');
        // Control: an ordinary file is named alone.
        await assert.rejects(writeQueryResultFile(vscode.Uri.file(plain), 'replacement'), vscode.CancellationError);
        assert.deepEqual(warning.mock.calls[1].arguments[1], { modal: true, detail: vscode.Uri.file(plain).fsPath });
        assert.equal(fs.readFileSync(plain, 'utf8'), 'original');
    } finally { exchange.mock.restore(); warning.mock.restore(); fs.rmSync(directory, { recursive: true, force: true }); }
});

for (const kind of ['query', 'cell']) {
    it(`reserves case and normalization variants of open database sidecars for ${kind} exports`, async () => {
        fs.mkdirSync('.tmp', { recursive: true });
        const directory = fs.mkdtempSync(path.resolve('.tmp/export-reserved-name-'));
        const real = path.join(directory, 'real'), alias = path.join(directory, 'alias');
        fs.mkdirSync(real); fs.symlinkSync(real, alias, 'junction');
        const databaseName = 'caf\u00e9.db';
        fs.writeFileSync(path.join(real, databaseName), 'registry fixture');
        DocumentRegistry.set('export-reserved-name', { uri: vscode.Uri.file(path.join(real, databaseName)) } as DatabaseDocument);
        const exportTo = (file: string) => kind === 'query'
            ? writeQueryResultFile(vscode.Uri.file(file), 'value\r\n7')
            : writeCellFile(vscode.Uri.file(file), Uint8Array.of(0, 255));
        try {
            // Reserve these spellings on all volumes, without relying on the
            // test machine's case-sensitivity or creating a filesystem probe.
            for (const suffix of ['-wal', '-shm', '-journal']) {
                for (const name of [`${databaseName}${suffix}`.toUpperCase(), `cafe\u0301.db${suffix}`]) {
                    await assert.rejects(exportTo(path.join(alias, name)), /open database.*journal/);
                    assert.deepEqual(fs.readdirSync(real).map(name => name.normalize('NFC')), [databaseName]);
                }
            }
            await exportTo(path.join(alias, 'CAFE-result.txt'));
            assert.ok(fs.existsSync(path.join(real, 'CAFE-result.txt')));
        } finally {
            DocumentRegistry.delete('export-reserved-name');
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
}

it('refuses an open database, its journals and their aliases as the table export destination', { skip: NO_FILE_SYMLINKS }, async () => {
    const confirmation = mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    fs.mkdirSync('.tmp', { recursive: true });
    const directory = fs.mkdtempSync(path.resolve('.tmp/table-export-destination-'));
    const real = path.join(directory, 'real'), alias = path.join(directory, 'alias');
    fs.mkdirSync(real); fs.symlinkSync(real, alias, 'junction');
    const file = path.join(real, 'open.db');
    const opened = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
    const operations = opened.operations!;
    await operations.executeQuery("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('row')");
    await operations.writeToFile(file);
    const databaseBytes = fs.readFileSync(file);
    const uri = vscode.Uri.file(file);
    DocumentRegistry.set('table-export-destination', { uri, databaseOperations: operations } as unknown as DatabaseDocument);
    let destination = '';
    const dialog = mock.method(vscode.window, 'showSaveDialog', async () => vscode.Uri.file(destination));
    const exportTo = async (target: string) => {
        destination = target;
        const result = await exportTableCommand({} as any, undefined,
            { table: 't', uri: uri.toString() }, ['v'], undefined, undefined, { format: 'csv' });
        if (!result.success) throw new Error('message' in result ? result.message : 'cancelled');
    };
    try {
        await assert.rejects(exportTo(file), /open database/);
        const shortcut = path.join(directory, 'shortcut.csv');
        fs.symlinkSync(file, shortcut);
        await assert.rejects(exportTo(shortcut), /aliases an open database/);
        for (const suffix of ['-wal', '-shm', '-journal']) {
            await assert.rejects(exportTo(path.join(alias, `open.db${suffix}`)), /open database.*journal/);
            await assert.rejects(exportTo(path.join(real, `OPEN.DB${suffix}`)), /open database.*journal/);
        }
        assert.deepEqual(fs.readFileSync(file), databaseBytes);
        assert.deepEqual(fs.readdirSync(real), ['open.db']);
        await exportTo(path.join(alias, 'open.csv'));
        assert.equal(fs.readFileSync(path.join(real, 'open.csv'), 'utf8'), 'v\nrow');
    } finally {
        dialog.mock.restore(); confirmation.mock.restore();
        DocumentRegistry.delete('table-export-destination');
        (operations as WasmDatabaseEngine).shutdown();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

it('refuses the open database as a non-local table export destination', async () => {
    const confirmation = mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    const opened = await createDatabaseEngine({ content: null, maxSize: 0, readOnlyMode: false });
    const operations = opened.operations!;
    await operations.executeQuery("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('row')");
    const uri = vscode.Uri.parse('vscode-sqlite://remote-open.db');
    DocumentRegistry.set('remote-table-export-destination', { uri, databaseOperations: operations } as unknown as DatabaseDocument);
    const dialog = mock.method(vscode.window, 'showSaveDialog', async () => uri);
    const rename = mock.method(vscode.workspace.fs, 'rename', async () => undefined);
    try {
        const result = await exportTableCommand({} as any, undefined,
            { table: 't', uri: uri.toString() }, ['v'], undefined, undefined, { format: 'csv' });
        assert.equal(result.success, false);
        assert.match('message' in result ? result.message : '', /open database/);
        assert.equal(rename.mock.callCount(), 0);
    } finally {
        rename.mock.restore(); dialog.mock.restore(); confirmation.mock.restore();
        DocumentRegistry.delete('remote-table-export-destination');
        (operations as WasmDatabaseEngine).shutdown();
    }
});
