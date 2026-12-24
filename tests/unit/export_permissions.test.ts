import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import * as vscode from 'vscode';

import { exportCopies, writeCellFile, writeQueryResultFile } from '../../src/tableExporter';
import { ReplacedFileAccessList, type AccessListHost } from '../../src/windowsAccessList';
import { macStoredListTools, type AccessEntryTools } from '../../src/posixAccessEntries';
import { allEntries, clearEntries, entriesForOther, handDownToOther, madeAsBefore, nothingReadsEntries, shareWithOther } from './helpers/access-entries';

/**
 * An export over an existing file leaves that file open to the accounts it
 * was open to and to no other, while the export runs and after it.
 */

/** A folder for one test, by its real path, removed after it. */
function scratch(t: TestContext): string {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'export-permissions-test-')));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    return folder;
}

/** Exports `text` over `file`, with the replacement confirmed. */
async function exportOver(t: TestContext, file: string, text: string): Promise<void> {
    const confirmation = t.mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
    try {
        await writeQueryResultFile(vscode.Uri.file(file), text);
    } finally {
        confirmation.mock.restore();
    }
}

const numberOf = (file: string): bigint => fs.statSync(file, { bigint: true }).ino;

/** The paths exports write their content to first, from now on. */
function firstWrittenTo(t: TestContext): string[] {
    const paths: string[] = [];
    const real = fs.createWriteStream;
    t.mock.method(fs, 'createWriteStream', (...args: Parameters<typeof real>) => {
        paths.push(String(args[0]));
        return real(...args);
    });
    return paths;
}

/** Whether `file` is in a directory of its own in the temporary folder, and not in `folder`. */
const inTemporaryFolder = (file: string, folder: string): boolean => path.dirname(file) !== folder
    && path.dirname(path.dirname(file)).toLowerCase() === fs.realpathSync.native(os.tmpdir()).toLowerCase();

describe('an export over a file with an access list of its own (Windows lists modelled)', () => {
    const FOLDER = 'D:AI(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)';
    const CUT_OFF = 'D:PAI(A;;FA;;;BA)(A;;FA;;;SY)';

    /** Has exports read lists as on Windows: `list` for `target`, the folder's for a new file; undefined: not readable. */
    function modelled(t: TestContext, target: string, list: string | undefined): void {
        let saved = '';
        const host: AccessListHost = {
            platform: 'win32',
            run(_program, args) {
                const given = args[0].endsWith(path.basename(target)) ? list : FOLDER;
                if (given === undefined) return { status: 5 };
                saved = `name\r\n${given}\r\n`;
                return { status: 0 };
            },
            withScratchFile: use => use('scratch-list'),
            readSavedList: () => saved,
            hold: () => () => undefined
        };
        const real = ReplacedFileAccessList.read;
        t.mock.method(ReplacedFileAccessList, 'read', (...args: Parameters<typeof real>) => real(args[0], args[1], args[2], args[3], host));
    }

    it('writes into that file, from a copy no other account can open', async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'an old and longer content');
        const before = numberOf(target);
        modelled(t, target, CUT_OFF);
        const written = firstWrittenTo(t);
        await exportOver(t, target, 'id\r\n1');
        assert.equal(fs.readFileSync(target, 'utf8'), 'id\r\n1');
        assert.equal(numberOf(target), before, 'the file is the one it was');
        assert.equal(written.length, 1);
        assert.ok(inTemporaryFolder(written[0], folder), written[0]);
        assert.equal(fs.existsSync(path.dirname(written[0])), false);
        assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
    });

    it('writes into a file whose list cannot be read, and says so', async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        const before = numberOf(target);
        modelled(t, target, undefined);
        const said = t.mock.method(console, 'warn', () => undefined);
        await exportOver(t, target, 'a longer content');
        assert.equal(fs.readFileSync(target, 'utf8'), 'a longer content');
        assert.equal(numberOf(target), before);
        assert.equal(said.mock.calls.filter(call => /permissions of the file an export replaces/.test(String(call.arguments[0]))).length, 1);
    });

    it('replaces a file that has the list a new file gets', async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        const before = numberOf(target);
        modelled(t, target, FOLDER);
        const written = firstWrittenTo(t);
        await exportOver(t, target, 'new');
        assert.equal(fs.readFileSync(target, 'utf8'), 'new');
        assert.notEqual(numberOf(target), before);
        assert.equal(path.dirname(written[0]), folder);
        assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
    });

    it('leaves that file alone where it changed meanwhile, and keeps the finished export where writing it fails', async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        modelled(t, target, CUT_OFF);
        const written = firstWrittenTo(t);
        const open = fs.promises.open;
        let then: (handle: import('node:fs/promises').FileHandle) => void = () => fs.writeFileSync(target, 'written by another program');
        t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
            const handle = await open(...args);
            if (args[1] === 'r+') then(handle);
            return handle;
        });
        await assert.rejects(exportOver(t, target, 'new'), /changed during the export/);
        assert.equal(fs.readFileSync(target, 'utf8'), 'written by another program');
        assert.equal(fs.existsSync(path.dirname(written[0])), false);

        // The mock's own does not fill placeholders in.
        t.mock.method(vscode.l10n, 't', (message: string, ...args: unknown[]) => message.replace(/\{(\d)\}/g, (_all, index) => String(args[Number(index)])));
        then = handle => { t.mock.method(handle, 'writeFile', async () => { throw new Error('the disk is gone'); }); };
        let kept = '';
        await assert.rejects(exportOver(t, target, 'new'), (error: Error) => {
            kept = /copy was kept as '(.*)'/.exec(error.message)?.[1] ?? '';
            return /may now be incomplete/.test(error.message) && /the disk is gone/.test(String(error.cause));
        });
        assert.equal(fs.readFileSync(kept, 'utf8'), 'new');
        assert.ok(inTemporaryFolder(kept, folder), kept);
        // A database save removes old directories of that name, and the ones exports left half way with them.
        assert.doesNotMatch(path.basename(path.dirname(kept)), /^sqlite-explorer-save-/);
        assert.equal(fs.existsSync(path.dirname(written[1])), false);
        fs.rmSync(path.dirname(kept), { recursive: true });
    });

    // Some file systems (ext4) give a new file the number of one just removed.
    for (const sameNumber of [false, true]) it(`does not wait where the finished export was replaced by a pipe${sameNumber ? ' that got its number' : ''}`, { skip: process.platform === 'win32' && 'POSIX pipes' }, async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        modelled(t, target, CUT_OFF);
        const written = firstWrittenTo(t);
        const open = fs.promises.open;
        let waited = false;
        t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
            const at = String(args[0]);
            if (at !== written[0]) return open(...args);
            const { dev, ino } = fs.statSync(at, { bigint: true });
            fs.rmSync(at);
            childProcess.execFileSync('mkfifo', [at]);
            // A writer lets an open that waits go on.
            const release = setTimeout(() => {
                waited = true;
                fs.closeSync(fs.openSync(at, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
            }, 3000);
            const handle = await open(...args).finally(() => clearTimeout(release));
            if (sameNumber) {
                const stat = handle.stat.bind(handle) as (options: { bigint: true }) => Promise<import('node:fs').BigIntStats>;
                t.mock.method(handle, 'stat', async () => Object.assign(await stat({ bigint: true }), { dev, ino }));
            }
            return handle;
        });
        await assert.rejects(exportOver(t, target, 'new'), /changed during the export/);
        assert.equal(waited, false);
        assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    });
});

describe('an export on Windows', { skip: process.platform === 'win32' ? false : 'Windows access lists' }, () => {
    const icacls = (...args: string[]): void => {
        const result = spawnSync('icacls', args, { encoding: 'utf8' });
        assert.equal(result.status, 0, `icacls ${args.join(' ')}: ${result.stdout}${result.stderr}`);
    };
    /** A file's list as Windows writes it. */
    const listOf = (file: string): string => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'access-list-test-'));
        try {
            icacls(file, '/save', path.join(folder, 'list'));
            return fs.readFileSync(path.join(folder, 'list'), 'utf16le').split(/\r?\n/)[1].trim();
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    };

    for (const [label, args] of [
        ['cut off from its folder', ['/inheritance:r', '/grant:r', '*S-1-5-18:(F)', '*S-1-3-4:(F)']],
        ['with an entry of its own', ['/deny', '*S-1-5-32-546:(R)']]
    ] as const) {
        it(`keeps the access list of a file ${label}`, async t => {
            const folder = scratch(t);
            const target = path.join(folder, 'report.csv');
            fs.writeFileSync(target, 'an old and longer content');
            icacls(target, ...args);
            const [list, number] = [listOf(target), numberOf(target)];
            const written = firstWrittenTo(t);
            await exportOver(t, target, 'new');
            assert.equal(fs.readFileSync(target, 'utf8'), 'new');
            assert.equal(listOf(target), list);
            assert.equal(numberOf(target), number);
            assert.ok(inTemporaryFolder(written[0], folder), written[0]);
            assert.equal(fs.existsSync(path.dirname(written[0])), false);
            assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
        });
    }

    it('replaces a file that has its folder\'s list', async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        const list = listOf(target);
        const written = firstWrittenTo(t);
        await exportOver(t, target, 'new');
        assert.equal(fs.readFileSync(target, 'utf8'), 'new');
        assert.equal(listOf(target), list);
        assert.equal(path.dirname(written[0]), folder);
        assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
    });
});

describe('an export over a file whose access-control entries nothing reads', { skip: process.platform === 'win32' && 'POSIX modes' }, () => {
    const modeOf = (file: string): number => fs.statSync(file).mode & 0o777;

    /** Has exports run as on a Linux host with no getfacl and no runtime, whose `ls` prints `mark` after a mode, or is BusyBox's. */
    function modelled(t: TestContext, mark: '+' | ' ' | 'busybox'): void {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        t.after(() => Object.defineProperty(process, 'platform', platform));
        Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
        nothingReadsEntries(t);
        if (mark === 'busybox') return;
        // Set by hand: of two mocks of one method, the first stays in place after the test.
        const others = childProcess.spawnSync;
        t.after(() => { childProcess.spawnSync = others; });
        childProcess.spawnSync = ((...args: unknown[]) => {
            if (!/\/ls$/.test(String(args[0]))) return (others as (...given: unknown[]) => unknown)(...args);
            const stdout = (args[1] as string[])[0] === '--version' ? 'ls (GNU coreutils) 9.4\n' : `-rw-rw----${mark} 1 me me 3 Dec  1 00:00 /proc/self/fd/3\n`;
            return { pid: 0, output: [], stdout, stderr: '', status: 0, signal: null };
        }) as typeof childProcess.spawnSync;
    }

    for (const mark of ['busybox', '+'] as const) {
        it(`writes into it where ${mark === '+' ? 'ls says that it has some' : 'nothing says whether it has any'}`, async t => {
            const folder = scratch(t);
            const target = path.join(folder, 'report.csv');
            fs.writeFileSync(target, 'an old and longer content');
            fs.chmodSync(target, 0o660);
            const before = numberOf(target);
            modelled(t, mark);
            const written = firstWrittenTo(t);
            await exportOver(t, target, 'new');
            assert.equal(fs.readFileSync(target, 'utf8'), 'new');
            assert.equal(numberOf(target), before);
            assert.equal(modeOf(target), 0o660);
            assert.equal(path.dirname(written[0]), folder);
            assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
        });
    }

    it('replaces it where ls says that it has none', async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        fs.chmodSync(target, 0o660);
        const before = numberOf(target);
        modelled(t, ' ');
        await exportOver(t, target, 'new');
        assert.equal(fs.readFileSync(target, 'utf8'), 'new');
        assert.notEqual(numberOf(target), before);
        assert.equal(modeOf(target), 0o660);
    });

    it('still exports over one it may not write', { skip: process.geteuid?.() === 0 && 'root may write any file' }, async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        fs.chmodSync(target, 0o400);
        modelled(t, 'busybox');
        await exportOver(t, target, 'new');
        assert.equal(fs.readFileSync(target, 'utf8'), 'new');
        assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
    });

    for (const [mark, mode] of [['+', 0o400], [' ', 0o464]] as const) {
        it(`replaces one it may not write with a file that ${mark === '+' ? 'only its owner may use, where ls says that it has some' : 'has its mode, where ls says that it has none'}`, {
            skip: process.geteuid?.() === 0 && 'root may write any file'
        }, async t => {
            const folder = scratch(t);
            const target = path.join(folder, 'report.csv');
            fs.writeFileSync(target, 'old');
            fs.chmodSync(target, 0o464);
            const before = numberOf(target);
            modelled(t, mark);
            await exportOver(t, target, 'new');
            assert.equal(fs.readFileSync(target, 'utf8'), 'new');
            assert.notEqual(numberOf(target), before);
            assert.equal(modeOf(target), mode);
            assert.deepEqual(fs.readdirSync(folder), ['report.csv']);
        });
    }

    it('keeps the entries of a file on Linux', {
        skip: !(process.platform === 'linux' && ['/usr/bin/getfacl', '/usr/bin/setfacl'].every(tool => fs.existsSync(tool))) && 'Linux with getfacl and setfacl'
    }, async t => {
        const folder = scratch(t);
        const target = path.join(folder, 'report.csv');
        fs.writeFileSync(target, 'old');
        // Its group refused and an account let in: the group bits of its mode are the mask.
        childProcess.execFileSync('/usr/bin/setfacl', ['-m', 'g::---,u:65534:rw-', target]);
        const entries = allEntries(target);
        assert.equal((modeOf(target) >> 3) & 7, 6);
        const before = numberOf(target);
        await exportOver(t, target, 'read by getfacl');
        assert.notEqual(numberOf(target), before);
        assert.deepEqual(allEntries(target), entries);
        nothingReadsEntries(t);
        await exportOver(t, target, 'read by nothing');
        assert.equal(fs.readFileSync(target, 'utf8'), 'read by nothing');
        assert.deepEqual(allEntries(target), entries);
    });
});

describe('an export to a workspace file system provider', () => {
    interface Uri { scheme: string; path: string; fsPath: string; fragment: string; with(change: { path?: string }): Uri; toString(): string }
    const uri = (at: string): Uri => ({
        scheme: 'vscode-local', path: at, fsPath: at, fragment: '',
        with: change => uri(change.path ?? at), toString: () => `vscode-local://${at}`
    });
    const TARGET = uri('/home/me/report.csv');

    /** Files with a mode: 0644 as they are made, kept by a write into them. A rename onto a file deletes it first. */
    function provider(t: TestContext) {
        const files = new Map<string, { bytes: Uint8Array; mode: number; mtime: number }>();
        const written: Array<{ path: string; text: string }> = [];
        const hooks: { onWrite?: (path: string) => void } = {};
        let clock = 1;
        const found = (target: Uri) => {
            const file = files.get(target.path);
            if (!file) throw Object.assign(new Error(`FileNotFound: ${target.path}`), { code: 'FileNotFound' });
            return file;
        };
        const value = {
            stat: async (target: Uri) => ({ type: 1, ctime: 1, mtime: found(target).mtime, size: found(target).bytes.byteLength, permissions: undefined }),
            readFile: async (target: Uri) => found(target).bytes.slice(),
            writeFile: async (target: Uri, bytes: Uint8Array) => {
                written.push({ path: target.path, text: new TextDecoder().decode(bytes) });
                files.set(target.path, { bytes: bytes.slice(), mode: files.get(target.path)?.mode ?? 0o644, mtime: ++clock });
                hooks.onWrite?.(target.path);
            },
            rename: async (from: Uri, to: Uri, options?: { overwrite?: boolean }) => {
                if (files.has(to.path) && !options?.overwrite) throw new Error('FileExists');
                files.set(to.path, found(from));
                files.delete(from.path);
            },
            delete: async (target: Uri) => { found(target); files.delete(target.path); }
        };
        const original = vscode.workspace.fs;
        Object.defineProperty(vscode.workspace, 'fs', { value, writable: true, configurable: true });
        t.after(() => Object.defineProperty(vscode.workspace, 'fs', { value: original, writable: true, configurable: true }));
        t.mock.method(vscode.window, 'showWarningMessage', async () => 'Replace');
        return { files, written, hooks };
    }
    /** The extension's storage on this machine, for one test. */
    function storage(t: TestContext): string {
        const folder = scratch(t);
        const before = exportCopies.storage;
        exportCopies.storage = vscode.Uri.file(folder);
        t.after(() => { exportCopies.storage = before; });
        return folder;
    }
    const exports: Array<[string, (text: string) => Promise<void>]> = [
        ['query', text => writeQueryResultFile(TARGET as never, text)],
        ['cell', text => writeCellFile(TARGET as never, Buffer.from(text))]
    ];

    for (const [kind, exportText] of exports) {
        it(`keeps the permissions of the file a ${kind} export replaces`, async t => {
            const { files, written } = provider(t);
            const copies = path.join(storage(t), 'workspace-save-copies');
            files.set(TARGET.path, { bytes: Buffer.from('old'), mode: 0o600, mtime: 1 });
            await exportText('the exported rows');
            assert.deepEqual([...files.keys()], [TARGET.path]);
            assert.equal(files.get(TARGET.path)!.mode, 0o600);
            assert.equal(new TextDecoder().decode(files.get(TARGET.path)!.bytes), 'the exported rows');
            // No other file there ever held it, and the copy kept on this machine is gone.
            assert.deepEqual(written.filter(each => each.text.includes('exported')).map(each => each.path), [TARGET.path]);
            assert.deepEqual(fs.readdirSync(copies), []);
        });
    }

    it('makes a new file, and does not replace one that appears meanwhile', async t => {
        const { files, hooks } = provider(t);
        storage(t);
        await writeQueryResultFile(TARGET as never, 'the exported rows');
        assert.deepEqual([...files.keys()], [TARGET.path]);
        assert.equal(files.get(TARGET.path)!.mode, 0o644);
        files.clear();
        hooks.onWrite = () => files.set(TARGET.path, { bytes: Buffer.from('another program'), mode: 0o600, mtime: 1 });
        await assert.rejects(writeQueryResultFile(TARGET as never, 'the exported rows'), /^Error: Export destination appeared during the export; retry$/);
        assert.deepEqual([...files.values()].map(each => String(each.bytes)), ['another program']);
    });

    it('keeps the whole export on this machine where the destination is written in part, and says so of the export', async t => {
        const { files, hooks } = provider(t);
        const copies = path.join(storage(t), 'workspace-save-copies');
        files.set(TARGET.path, { bytes: Buffer.from('old'), mode: 0o600, mtime: 1 });
        hooks.onWrite = at => {
            if (at !== TARGET.path) return;
            files.get(at)!.bytes = Buffer.from('the exp');
            throw new Error('provider went away');
        };
        await assert.rejects(writeQueryResultFile(TARGET as never, 'the exported rows'), (error: Error) => {
            assert.match(error.message, /^The export could not be written to its destination, which may now be incomplete\. A complete copy was kept as /);
            const [kept] = fs.readdirSync(copies);
            assert.equal(path.normalize(error.message.split(' was kept as ')[1]), path.join(copies, kept));
            assert.equal(fs.readFileSync(path.join(copies, kept), 'utf8'), 'the exported rows');
            return true;
        });
    });

    it('says of an export that its destination was gone once it was written', async t => {
        const { files, hooks } = provider(t);
        storage(t);
        files.set(TARGET.path, { bytes: Buffer.from('old'), mode: 0o600, mtime: 1 });
        hooks.onWrite = at => { if (at === TARGET.path) files.delete(at); };
        await assert.rejects(writeQueryResultFile(TARGET as never, 'the exported rows'),
            /^Error: The destination changed while the export was written to it and may not hold it\. A complete copy was kept as /);
    });
});

describe('an export in a folder that hands an entry down (macOS)', { skip: process.platform !== 'darwin' && 'macOS entries' }, () => {
    /** What another account could read of the export's file when it is first written, and what was in the folder then. */
    function whileWriting(t: TestContext, folder: string): Array<{ path: string; entries: string[]; names: string[] }> {
        const seen: Array<{ path: string; entries: string[]; names: string[] }> = [];
        const real = fs.createWriteStream;
        t.mock.method(fs, 'createWriteStream', (...args: Parameters<typeof real>) => {
            const stream = real(...args);
            const write = stream.write;
            stream.write = function (this: typeof stream, ...given: unknown[]) {
                seen.push({ path: String(args[0]), entries: entriesForOther(String(args[0])), names: fs.readdirSync(folder) });
                return (write as (...all: unknown[]) => boolean).apply(this, given);
            } as typeof stream.write;
            return stream;
        });
        return seen;
    }
    function shared(t: TestContext): { folder: string; target: string } {
        const folder = scratch(t);
        t.after(() => clearEntries(folder));
        const target = path.join(folder, 'salaries.csv');
        handDownToOther(folder);
        fs.writeFileSync(target, 'old', { mode: 0o600 });
        childProcess.execFileSync('/bin/chmod', ['-N', target]);
        assert.deepEqual(entriesForOther(target), []);
        return { folder, target };
    }

    it('writes to a file that lets in no account the replaced one does not', async t => {
        const { folder, target } = shared(t);
        const before = numberOf(target);
        const seen = whileWriting(t, folder);
        await exportOver(t, target, 'new');
        assert.equal(fs.readFileSync(target, 'utf8'), 'new');
        assert.notEqual(numberOf(target), before);
        assert.equal(seen.length, 1);
        assert.equal(path.dirname(seen[0].path), folder);
        assert.deepEqual(seen[0].entries, []);
        assert.deepEqual(entriesForOther(target), []);
        assert.equal(fs.statSync(target).mode & 0o777, 0o600);
        assert.deepEqual(fs.readdirSync(folder), ['salaries.csv']);
    });

    it('gives a new file what its folder hands down, and keeps it where that file is replaced', async t => {
        const { folder } = shared(t);
        const target = path.join(folder, 'new.csv');
        await exportOver(t, target, 'first');
        const entries = entriesForOther(target);
        assert.equal(entries.length, 1);
        await exportOver(t, target, 'second');
        assert.equal(fs.readFileSync(target, 'utf8'), 'second');
        assert.deepEqual(entriesForOther(target), entries);
    });

    for (const how of ['no program makes a file without them', 'a file made without them has them all the same'] as const) {
        it(`writes into the replaced file where ${how}`, async t => {
            const { folder, target } = shared(t);
            const before = numberOf(target);
            if (how === 'no program makes a file without them') madeAsBefore(t);
            else {
                const tools = macStoredListTools as Required<AccessEntryTools>;
                const bare = tools.bare.bind(tools);
                t.mock.method(tools, 'bare', (...args: Parameters<typeof bare>) => {
                    const answer = bare(...args);
                    if (typeof answer !== 'object') return answer;
                    shareWithOther(path.join(folder, args[1]));
                    return { ...answer, bare: false };
                });
            }
            const seen = whileWriting(t, folder);
            await exportOver(t, target, 'new');
            assert.equal(fs.readFileSync(target, 'utf8'), 'new');
            assert.equal(numberOf(target), before);
            assert.deepEqual(entriesForOther(target), []);
            assert.equal(seen.length, 1);
            assert.ok(inTemporaryFolder(seen[0].path, folder), seen[0].path);
            assert.deepEqual([seen[0].entries, seen[0].names], [[], ['salaries.csv']]);
            assert.equal(fs.existsSync(path.dirname(seen[0].path)), false);
        });
    }

    it('replaces a file that has the entries every new file there has, also one this account may only read', async t => {
        const { folder, target } = shared(t);
        shareWithOther(target);
        fs.chmodSync(target, 0o444);
        const before = numberOf(target);
        const entries = entriesForOther(target);
        const tools = macStoredListTools as Required<AccessEntryTools>;
        const bare = tools.bare.bind(tools);
        t.mock.method(tools, 'bare', (...args: Parameters<typeof bare>) => {
            const answer = bare(...args);
            if (typeof answer !== 'object') return answer;
            shareWithOther(path.join(folder, args[1]));
            return { ...answer, bare: false };
        });
        await exportOver(t, target, 'new');
        assert.equal(fs.readFileSync(target, 'utf8'), 'new');
        assert.notEqual(numberOf(target), before);
        assert.deepEqual(entriesForOther(target), entries);
        assert.deepEqual(fs.readdirSync(folder), ['salaries.csv']);
    });
});
