import './vscode_mock_setup'; // Must be first

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

import esbuild from 'esbuild';

import { mockVscode } from './mocks/vscode';
import {
    captureWorkspaceFileGeneration,
    DESTINATION_READ_CAP_BYTES,
    replaceWorkspaceFile
} from '../../src/atomicWorkspaceWrite';
import { accessEntryTools, type AccessEntryTools } from '../../src/posixAccessEntries';
import { adoptRuntimeKnowledge, runtimeWriteLock } from '../../src/runtimeWriteLock';
import { nativeBinaryPathFor } from '../../src/nativeRuntime';
import { windowsFolderSecurity } from '../../src/windowsFolderAccess';

/** An account id for the stand-in of Windows' list reader. */
const WINDOWS_ME = 'S-1-5-21-1000-1000-1000-1000';

// A save through vscode.workspace.fs, as VS Code Web and virtual workspaces
// make it. The provider below behaves like VS Code's file service where it
// matters: rename(..., { overwrite: true }) onto an existing file deletes that
// file first and then renames, so for a moment the destination does not exist.

interface Uri { scheme: string; path: string; fragment: string; with(change: { path?: string }): Uri; toString(): string }
const uri = (path: string): Uri => ({
    scheme: 'vscode-vfs',
    path,
    fragment: '',
    with: change => uri(change.path ?? path),
    toString: () => `vscode-vfs://${path}`
});

const TARGET = uri('/repo/data.db');
const OLD = new TextEncoder().encode('old database image');
const NEW = new TextEncoder().encode('new database image, longer than the old one');

interface Hooks {
    beforeWrite?: (path: string) => void;
    beforeRename?: () => void;
    beforeDelete?: (path: string) => void;
}

function provider(hooks: Hooks = {}) {
    const files = new Map<string, { bytes: Uint8Array; mtime: number }>();
    const operations: string[] = [];
    let clock = 1;
    const missing = (path: string) => Object.assign(new Error(`FileNotFound: ${path}`), { code: 'FileNotFound' });
    const fs = {
        stat: async (target: Uri) => {
            const file = files.get(target.path);
            if (!file) throw missing(target.path);
            return { type: 1, ctime: 1, mtime: file.mtime, size: file.bytes.byteLength, permissions: undefined };
        },
        readFile: async (target: Uri) => {
            const file = files.get(target.path);
            if (!file) throw missing(target.path);
            return file.bytes.slice();
        },
        writeFile: async (target: Uri, bytes: Uint8Array) => {
            operations.push(`write ${target.path === TARGET.path ? 'destination' : 'sibling'}`);
            hooks.beforeWrite?.(target.path);
            files.set(target.path, { bytes: bytes.slice(), mtime: ++clock });
        },
        rename: async (from: Uri, to: Uri, options?: { overwrite?: boolean }) => {
            operations.push(`rename overwrite=${String(options?.overwrite)}`);
            hooks.beforeRename?.();
            if (files.has(to.path)) {
                if (!options?.overwrite) throw Object.assign(new Error(`FileExists: ${to.path}`), { code: 'FileExists' });
                files.delete(to.path);
                operations.push('destination deleted');
            }
            const file = files.get(from.path);
            if (!file) throw missing(from.path);
            files.delete(from.path);
            files.set(to.path, file);
        },
        delete: async (target: Uri) => {
            operations.push(`delete ${target.path === TARGET.path ? 'destination' : 'sibling'}`);
            hooks.beforeDelete?.(target.path);
            if (!files.delete(target.path)) throw missing(target.path);
        },
        // A folder exists while a file is in it.
        readDirectory: async (target: Uri) => {
            const inside = [...files.keys()].filter(path => path.startsWith(`${target.path}/`))
                .map(path => path.slice(target.path.length + 1)).filter(leaf => !leaf.includes('/'));
            if (inside.length === 0) throw missing(target.path);
            return inside.map(leaf => [leaf, 1]);
        }
    };
    const siblings = () => [...files.keys()].filter(path => path !== TARGET.path);
    return { fs, files, operations, siblings };
}

// A provider whose files share `room` bytes. A write empties the file, writes
// what fits and then fails; with `keepsEmptied`, as on a filesystem that keeps
// snapshots, the emptied bytes stay taken.
function providerWithRoom(room: number, keepsEmptied: boolean) {
    const store = provider();
    const taken = new Map<string, number>();
    const used = () => [...store.files].reduce((sum, [path, file]) => sum + file.bytes.byteLength + (taken.get(path) ?? 0), 0);
    let clock = 100;
    store.fs.writeFile = async (target: Uri, bytes: Uint8Array) => {
        store.operations.push(`write ${target.path === TARGET.path ? 'destination' : 'sibling'}`);
        const previous = store.files.get(target.path);
        taken.set(target.path, keepsEmptied && previous ? previous.bytes.byteLength : 0);
        store.files.set(target.path, { bytes: new Uint8Array(0), mtime: ++clock });
        const free = room - used();
        if (bytes.byteLength > free) {
            store.files.set(target.path, { bytes: bytes.slice(0, Math.max(0, free)), mtime: ++clock });
            throw new Error('ENOSPC: no space left on device');
        }
        taken.delete(target.path);
        store.files.set(target.path, { bytes: bytes.slice(), mtime: ++clock });
    };
    return store;
}

describe('replacing a database through a workspace file system provider', () => {
    let originalFs: unknown;
    const install = (fs: unknown) => Object.defineProperty(mockVscode.workspace, 'fs', {
        value: fs, writable: true, configurable: true
    });
    beforeEach(() => { originalFs = mockVscode.workspace.fs; });
    afterEach(() => { install(originalFs); });

    it('compares a destination larger than its limit by its stat alone, without reading it, and says so once', async () => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        // The provider reports a size no read could hold.
        const stat = store.fs.stat;
        store.fs.stat = async (target: Uri) => target.path === TARGET.path ? { ...(await stat(target)), size: 2 ** 40 } : stat(target);
        let reads = 0;
        const read = store.fs.readFile;
        store.fs.readFile = async (target: Uri) => { if (target.path === TARGET.path) reads++; return read(target); };
        install(store.fs);
        const told: string[] = [];
        const generation = await captureWorkspaceFileGeneration(TARGET as never, 1024, message => told.push(message));
        assert.equal(reads, 0);
        assert.equal(generation.exists && generation.fingerprint.digest, undefined);
        await captureWorkspaceFileGeneration(TARGET as never, 1024, message => told.push(message));
        assert.equal(told.length, 1);
        assert.match(told[0], /larger than 1024 bytes is compared with what it held by its size, times and permissions, not by its contents/);

        await replaceWorkspaceFile(TARGET as never, NEW, generation);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.equal(reads, 0);

        // A change of its times between the look and the write still stops the save.
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const before = await captureWorkspaceFileGeneration(TARGET as never, 1024);
        store.files.set(TARGET.path, { bytes: OLD, mtime: 99 });
        await assert.rejects(replaceWorkspaceFile(TARGET as never, NEW, before), /changed while the database was being saved/);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        assert.equal(reads, 0);
    });

    it('reads a destination within its limit, as before, and compares its contents', async () => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        let reads = 0;
        const read = store.fs.readFile;
        store.fs.readFile = async (target: Uri) => { if (target.path === TARGET.path) reads++; return read(target); };
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never, OLD.byteLength);
        assert.equal(reads, 1);
        assert.ok(generation.exists && generation.fingerprint.digest instanceof Uint8Array);
        // Same size and times, other contents: the contents tell them apart.
        const other = OLD.slice(); other[0] ^= 1;
        store.files.set(TARGET.path, { bytes: other, mtime: 1 });
        await assert.rejects(replaceWorkspaceFile(TARGET as never, NEW, generation), /changed while the database was being saved/);
        assert.equal(reads, 2);
    });

    it('writes an existing destination in place and never removes it', async () => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        store.operations.length = 0;

        await replaceWorkspaceFile(TARGET as never, NEW, generation);

        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(store.siblings(), []);
        assert.deepEqual(store.operations, ['write sibling', 'write destination', 'delete sibling']);
    });

    it('keeps the complete copy and names it when the destination write fails part-way', async () => {
        const failure = new Error('provider went away');
        const store = provider({
            beforeWrite: path => {
                if (path !== TARGET.path) return;
                // A provider may truncate before it rejects.
                store.files.set(TARGET.path, { bytes: new Uint8Array(0), mtime: 99 });
                throw failure;
            }
        });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        await assert.rejects(
            replaceWorkspaceFile(TARGET as never, NEW, generation),
            (error: Error) => {
                const [sibling] = store.siblings();
                assert.ok(sibling, 'the sibling copy must remain');
                assert.ok(error.message.includes(`vscode-vfs://${sibling}`), error.message);
                assert.equal(error.cause, failure);
                assert.deepEqual(store.files.get(sibling)?.bytes, NEW);
                return true;
            }
        );
        assert.equal(store.operations.includes('delete sibling'), false);
    });

    it('leaves the destination alone and removes its copy when the destination changed meanwhile', async () => {
        const store = provider({
            beforeWrite: path => {
                if (path !== TARGET.path) store.files.set(TARGET.path, { bytes: new TextEncoder().encode('someone else'), mtime: 50 });
            }
        });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        await assert.rejects(
            replaceWorkspaceFile(TARGET as never, NEW, generation),
            /destination changed while the database was being saved/i
        );
        assert.deepEqual(new TextDecoder().decode(store.files.get(TARGET.path)?.bytes), 'someone else');
        assert.deepEqual(store.siblings(), []);
        assert.equal(store.operations.includes('write destination'), false);
    });

    it('creates a new destination with a rename that cannot overwrite', async () => {
        const store = provider();
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        assert.deepEqual(generation, { exists: false, readLimit: DESTINATION_READ_CAP_BYTES });

        await replaceWorkspaceFile(TARGET as never, NEW, generation);

        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(store.siblings(), []);
        assert.deepEqual(store.operations, ['write sibling', 'rename overwrite=false']);
    });

    it('does not overwrite a destination that appears just before the rename', async () => {
        const store = provider({
            beforeRename: () => { store.files.set(TARGET.path, { bytes: OLD, mtime: 7 }); }
        });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        await assert.rejects(replaceWorkspaceFile(TARGET as never, NEW, generation), /FileExists/);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        assert.deepEqual(store.siblings(), []);
        assert.equal(store.operations.includes('destination deleted'), false);
    });

    it('reports a save as done when its copy cannot be removed afterwards', async () => {
        const busy = new Error('busy');
        const store = provider({ beforeDelete: () => { throw busy; } });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        const warnings: Array<{ message: string; error: unknown }> = [];

        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, (message, error) => {
            warnings.push({ message, error });
        });

        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0].error, busy);
        assert.ok(warnings[0].message.includes(`vscode-vfs://${store.siblings()[0]}`), warnings[0].message);
    });

    // What the destination's name leads to once the provider has written.
    const AFTER_THE_WRITE: Record<string, (store: ReturnType<typeof provider>) => void> = {
        'is a link': store => {
            const { stat } = store.fs;
            store.fs.stat = async target => ({ ...await stat(target), type: target.path === TARGET.path ? 1 | 64 : 1 });
        },
        'leads to nothing': store => { store.files.delete(TARGET.path); }
    };
    // Has `then` run once the destination was written, before the write answers.
    const afterTheWrite = (store: ReturnType<typeof provider>, then: () => void) => {
        const { writeFile } = store.fs;
        store.fs.writeFile = async (target, bytes) => {
            await writeFile(target, bytes);
            if (target.path === TARGET.path) then();
        };
    };

    for (const [what, happens] of Object.entries(AFTER_THE_WRITE)) {
        it(`fails and keeps the complete copy when the destination's name ${what} after the write`, async () => {
            const store = provider();
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            afterTheWrite(store, () => happens(store));
            install(store.fs);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);

            const error = await replaceWorkspaceFile(TARGET as never, NEW, generation)
                .then(() => undefined, (reason: unknown) => reason as Error);

            assert.ok(error, 'the save must fail');
            assert.match(error.message, /destination changed while the database was written to it/);
            const [sibling] = store.siblings();
            assert.ok(sibling, 'the sibling copy must remain');
            assert.ok(error.message.includes(`vscode-vfs://${sibling}`), error.message);
            assert.deepEqual(store.files.get(sibling)?.bytes, NEW);
        });
    }

    it('reports a save as done when the provider stops answering after the write', async () => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const lost = new Error('Unavailable: connection lost');
        afterTheWrite(store, () => { store.fs.stat = async () => { throw lost; }; });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        const warnings: unknown[] = [];

        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, (_message, error) => warnings.push(error));

        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(warnings, [lost]);
        assert.deepEqual(store.siblings(), []);
    });

    it('looks at the destination once more after it has compared its contents, right before the write', async t => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        const { subtle } = require('node:crypto').webcrypto as typeof globalThis.crypto;
        const digest = subtle.digest.bind(subtle);
        t.mock.method(subtle, 'digest', async (...args: Parameters<typeof digest>) => {
            const result = await digest(...args);
            AFTER_THE_WRITE['is a link'](store);
            return result;
        });

        await assert.rejects(replaceWorkspaceFile(TARGET as never, NEW, generation), /Cannot inspect the database destination/);

        assert.equal(store.operations.includes('write destination'), false);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        assert.deepEqual(store.siblings(), []);
    });
});

// The extension's own storage is a folder on this machine. On the desktop VS Code
// gives it a vscode-userdata URI; its fsPath names the folder either way.
describe('keeping the copy of an existing destination in the extension storage', () => {
    let originalFs: unknown;
    let storageFolder: string;
    const install = (fs: unknown) => Object.defineProperty(mockVscode.workspace, 'fs', {
        value: fs, writable: true, configurable: true
    });
    beforeEach(() => {
        originalFs = mockVscode.workspace.fs;
        storageFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-storage-'));
    });
    afterEach(() => {
        install(originalFs);
        fs.rmSync(storageFolder, { recursive: true, force: true });
    });

    const posix = process.platform !== 'win32';
    const storageAt = (folder: string, scheme = 'vscode-userdata') => ({ ...mockVscode.Uri.file(folder), scheme });
    const storage = (scheme?: string) => storageAt(storageFolder, scheme);
    const copyFolder = () => path.join(storageFolder, 'workspace-save-copies');
    const copies = () => fs.existsSync(copyFolder())
        ? fs.readdirSync(copyFolder()).map(name => path.join(copyFolder(), name))
        : [];
    const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
    // What a file beside the destination held: its length, and whether every byte was zero.
    const besideContent = (bytes: Uint8Array) => ({ length: bytes.byteLength, onlyZeros: bytes.every(byte => byte === 0) });
    const zerosOf = (image: Uint8Array) => ({ length: image.byteLength, onlyZeros: true });
    // Installs the provider and records every write beside the destination.
    const installRecordingBesideWrites = (store: ReturnType<typeof provider>) => {
        const writes: Array<ReturnType<typeof besideContent>> = [];
        install({
            ...store.fs,
            writeFile: async (target: Uri, bytes: Uint8Array) => {
                if (target.path !== TARGET.path && target.path.startsWith('/repo/.')) writes.push(besideContent(bytes));
                return store.fs.writeFile(target, bytes);
            }
        });
        return writes;
    };

    // This account's temporary folder for one test, so that a copy made there
    // can be found. With `blocked` it names a file, in which nothing can be made.
    // The session's runtime folder, where a copy goes on Linux that the temporary
    // folder does not take, is unset for the test.
    const withTemporaryFolder = async (body: (folder: string) => Promise<void>, options: { blocked?: boolean } = {}) => {
        const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-tmpdir-')));
        const given = options.blocked ? path.join(folder, 'a-file') : folder;
        if (options.blocked) fs.writeFileSync(given, '');
        const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
        Object.assign(process.env, { TMPDIR: given, TEMP: given, TMP: given });
        delete process.env.XDG_RUNTIME_DIR;
        try {
            await body(folder);
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            fs.chmodSync(folder, 0o700);
            fs.rmSync(folder, { recursive: true, force: true });
        }
    };
    interface SeenCopy { directory: string; bytes: Uint8Array; mode: number; directoryMode: number; entries?: string[] }
    // macOS: the entries `ls` shows on a file.
    const lsEntries = (file: string) => execFileSync('/bin/ls', ['-lde', file], { encoding: 'utf8' })
        .split('\n').filter(line => /^ \d+: /.test(line));
    // Saves NEW over OLD and records every copy in the storage's copy folder
    // and in the temporary folder while the destination is written.
    const saveRecordingCopies = async (temporary: string, warn: (message: string) => void, at: unknown = storage()) => {
        const seenInStorage: SeenCopy[] = [];
        const seenInTemporary: SeenCopy[] = [];
        const look = (directory: string): SeenCopy[] => fs.readdirSync(directory).map(name => ({
            directory,
            bytes: new Uint8Array(fs.readFileSync(path.join(directory, name))),
            mode: modeOf(path.join(directory, name)),
            directoryMode: modeOf(directory),
            ...(process.platform === 'darwin' ? { entries: lsEntries(path.join(directory, name)) } : {})
        }));
        const store = provider({
            beforeWrite: written => {
                if (written !== TARGET.path) return;
                if (fs.existsSync(copyFolder())) seenInStorage.push(...look(copyFolder()));
                for (const name of fs.readdirSync(temporary).filter(name => name.startsWith('sqlite-explorer-cop'))) {
                    seenInTemporary.push(...look(path.join(temporary, name)));
                }
            }
        });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const besideWrites = installRecordingBesideWrites(store);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        store.operations.length = 0;
        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, message => warn(message), at as never);
        return { store, besideWrites, seenInStorage, seenInTemporary, leftInTemporary: fs.readdirSync(temporary) };
    };
    const assertCopiedInTemporaryFolder = (run: Awaited<ReturnType<typeof saveRecordingCopies>>, temporary: string) => {
        assert.deepEqual(run.seenInStorage, []);
        assert.equal(run.seenInTemporary.length, 1, 'one complete copy in the temporary folder while the destination is written');
        assert.deepEqual(run.seenInTemporary[0].bytes, NEW);
        assert.equal(path.dirname(run.seenInTemporary[0].directory), temporary);
        if (posix) {
            assert.equal(run.seenInTemporary[0].mode, 0o600);
            assert.equal(run.seenInTemporary[0].directoryMode, 0o700);
        }
        assert.deepEqual(run.besideWrites, [zerosOf(NEW)]);
        assert.deepEqual(run.store.operations, ['write sibling', 'write destination', 'delete sibling']);
        assert.deepEqual(run.store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(run.store.siblings(), []);
        assert.deepEqual(run.leftInTemporary.flatMap(name => fs.readdirSync(path.join(temporary, name))), [],
            'the copy is removed once the destination is written');
        assert.deepEqual(copies(), []);
    };

    for (const scheme of ['file', 'vscode-userdata']) {
        it(`writes the copy owner-only there and removes it once the destination is written (${scheme})`, async () => {
            let seen: Array<{ bytes: Uint8Array; mode: number }> = [];
            let besideDuringWrite: Array<ReturnType<typeof besideContent>> = [];
            let folderMode = -1;
            const store = provider({
                beforeWrite: written => {
                    if (written !== TARGET.path) return;
                    seen = copies().map(copy => ({ bytes: new Uint8Array(fs.readFileSync(copy)), mode: modeOf(copy) }));
                    besideDuringWrite = store.siblings().map(sibling => besideContent(store.files.get(sibling)!.bytes));
                    if (fs.existsSync(copyFolder())) folderMode = modeOf(copyFolder());
                }
            });
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            const besideWrites = installRecordingBesideWrites(store);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            store.operations.length = 0;

            await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage(scheme) as never);

            assert.equal(seen.length, 1, 'one complete copy exists while the destination is written');
            assert.deepEqual(seen[0].bytes, NEW);
            if (posix) {
                assert.equal(seen[0].mode, 0o600);
                assert.equal(folderMode, 0o700);
            }
            assert.deepEqual(besideDuringWrite, [zerosOf(NEW)], "the file beside the destination holds zeros of the image's length");
            assert.deepEqual(besideWrites, [zerosOf(NEW)]);
            assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
            assert.deepEqual(store.siblings(), []);
            assert.deepEqual(store.operations, ['write sibling', 'write destination', 'delete sibling']);
            assert.deepEqual(copies(), []);
        });
    }

    it('keeps one complete copy per database there and names it when the destination write fails', async () => {
        const failure = new Error('provider went away');
        const OTHER = uri('/repo/other.db');
        let clock = 100;
        const store = provider({
            beforeWrite: written => {
                if (written !== TARGET.path && written !== OTHER.path) return;
                // A provider may truncate before it rejects.
                store.files.set(written, { bytes: new Uint8Array(0), mtime: ++clock });
                throw failure;
            }
        });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        store.files.set(OTHER.path, { bytes: OLD, mtime: 1 });
        const besideWrites = installRecordingBesideWrites(store);
        const NEWER = new TextEncoder().encode('a newer database image');
        const attempt = async (target: Uri, image: Uint8Array) => {
            const generation = await captureWorkspaceFileGeneration(target as never);
            return replaceWorkspaceFile(target as never, image, generation, undefined, undefined, storage() as never)
                .then(() => undefined, (reason: unknown) => reason);
        };

        for (const image of [NEW, NEWER]) {
            const error = await attempt(TARGET, image);
            assert.ok(error instanceof Error);
            assert.equal(error.cause, failure);
            const kept = copies();
            assert.equal(kept.length, 1, 'one copy for the database');
            assert.ok(error.message.includes(path.basename(kept[0])), error.message);
            assert.deepEqual(new Uint8Array(fs.readFileSync(kept[0])), image);
            if (posix) assert.equal(modeOf(kept[0]), 0o600);
        }
        const error = await attempt(OTHER, NEW);
        assert.ok(error instanceof Error);
        assert.equal(copies().length, 2, 'another database keeps a copy of its own');
        assert.deepEqual([...store.files.keys()].sort(), [OTHER.path, TARGET.path].sort());
        assert.deepEqual(besideWrites, [NEW, NEWER, NEW].map(zerosOf));
    });

    it("keeps the complete copy there when the destination's name is a link after the write", async () => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const { writeFile } = store.fs;
        store.fs.writeFile = async (target, bytes) => {
            await writeFile(target, bytes);
            // The link leads to a file that holds what the destination held.
            if (target.path !== TARGET.path) return;
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            const { stat } = store.fs;
            store.fs.stat = async given => ({ ...await stat(given), type: given.path === TARGET.path ? 1 | 64 : 1 });
        };
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        const error = await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never)
            .then(() => undefined, (reason: unknown) => reason as Error);

        assert.ok(error, 'the save must fail');
        const kept = copies();
        assert.equal(kept.length, 1);
        assert.ok(error.message.includes(path.basename(kept[0])), error.message);
        assert.deepEqual(new Uint8Array(fs.readFileSync(kept[0])), NEW);
        assert.deepEqual(store.siblings(), []);
    });

    it('leaves in the copy that two overlapping failed saves name the image of the one that fails last', async () => {
        const store = provider();
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const FIRST = new Uint8Array(60).fill(3);
        const SECOND = new Uint8Array(70).fill(4);
        let clock = 100;
        let destinationWrites = 0;
        let bothWriting!: () => void;
        const writing = new Promise<void>(resolve => { bothWriting = resolve; });
        let oneFailed!: () => void;
        const failedOnce = new Promise<void>(resolve => { oneFailed = resolve; });
        let deletes = 0;
        install({
            ...store.fs,
            writeFile: async (target: Uri, bytes: Uint8Array) => {
                if (target.path !== TARGET.path) return store.fs.writeFile(target, bytes);
                // Both saves reach the destination before either changes it.
                if (++destinationWrites === 2) bothWriting();
                await writing;
                store.files.set(TARGET.path, { bytes: new Uint8Array(0), mtime: ++clock });
                throw new Error('provider went away');
            },
            delete: async (target: Uri) => {
                // The first removal beside the destination waits until the other save has failed.
                if (++deletes === 1) await failedOnce;
                return store.fs.delete(target);
            }
        });
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        const failedImages: Uint8Array[] = [];
        const attempt = (image: Uint8Array) =>
            replaceWorkspaceFile(TARGET as never, image, generation, undefined, undefined, storage() as never)
                .then(() => undefined, (reason: unknown) => {
                    failedImages.push(image);
                    oneFailed();
                    return reason;
                });

        const errors = await Promise.all([attempt(FIRST), attempt(SECOND)]);

        assert.equal(failedImages.length, 2);
        const kept = copies();
        assert.equal(kept.length, 1, 'one copy for the database');
        for (const error of errors) {
            assert.ok(error instanceof Error);
            assert.ok(error.message.includes(path.basename(kept[0])), error.message);
        }
        assert.deepEqual(new Uint8Array(fs.readFileSync(kept[0])), failedImages[1]);
    });

    it("reports the provider's own error and keeps no copy when it refuses the destination write", async () => {
        const refusal = new Error('NoPermissions: read-only file');
        const store = provider({ beforeWrite: written => { if (written === TARGET.path) throw refusal; } });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        await assert.rejects(
            replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never),
            (error: unknown) => error === refusal
        );
        assert.deepEqual(copies(), []);
        assert.deepEqual(store.siblings(), []);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        assert.deepEqual(store.operations.slice(-3), ['write sibling', 'write destination', 'delete sibling']);
    });

    it('makes an existing copy folder owner-only before the copy is written', { skip: !posix }, async () => {
        fs.mkdirSync(copyFolder(), { mode: 0o755 });
        fs.chmodSync(copyFolder(), 0o755);
        let folderMode = -1;
        const store = provider({
            beforeWrite: written => { if (written === TARGET.path) folderMode = modeOf(copyFolder()); }
        });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never);

        assert.equal(folderMode, 0o700);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
    });

    it('takes off the entries the copy folder hands down before the copy is made in it', { skip: process.platform !== 'darwin' }, async () => {
        const entriesOf = (file: string) => execFileSync('/bin/ls', ['-lde', file], { encoding: 'utf8' })
            .split('\n').filter(line => /^ \d+: /.test(line));
        try {
            // With the stored list, and with `ls` and `chmod` as where there is no Ruby.
            for (const [storedLists, handsDown] of [[undefined, false], [undefined, true], [false, true]] as const) {
                accessEntryTools.storedLists = storedLists;
                fs.rmSync(copyFolder(), { recursive: true, force: true });
                fs.mkdirSync(copyFolder(), { mode: 0o700 });
                // An entry the folder hands down to what is made in it.
                if (handsDown) execFileSync('/bin/chmod', ['+a', 'everyone allow read,file_inherit', copyFolder()]);
                let seen: Array<{ copy: string[]; folder: string[]; mode: number }> = [];
                const store = provider({
                    beforeWrite: written => {
                        if (written === TARGET.path) {
                            seen = copies().map(copy => ({ copy: entriesOf(copy), folder: entriesOf(copyFolder()), mode: modeOf(copy) }));
                        }
                    }
                });
                store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
                install(store.fs);
                const generation = await captureWorkspaceFileGeneration(TARGET as never);

                await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never);

                assert.deepEqual(seen, [{ copy: [], folder: [], mode: 0o600 }],
                    `${handsDown ? 'a folder that hands an entry down' : 'a folder without entries'}${storedLists === false ? ', ls and chmod' : ''}`);
                assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
                assert.deepEqual(copies(), []);
            }
        } finally {
            accessEntryTools.storedLists = undefined;
        }
    });

    it('makes the copy in the temporary folder, and creates nothing, when a link to nothing is at the copy folder\'s name', { skip: !posix }, async () => {
        const nowhere = path.join(storageFolder, 'nowhere');
        fs.symlinkSync(nowhere, copyFolder());
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
            assertCopiedInTemporaryFolder(run, temporary);
            assert.equal(warnings.length, 1);
            assert.equal(fs.existsSync(nowhere), false);
            assert.equal(fs.lstatSync(copyFolder()).isSymbolicLink(), true);
        });
    });

    it('makes the copy in the temporary folder when the entries of the copy folder cannot be taken off', { skip: process.platform !== 'darwin' }, async () => {
        // An allowing entry, as the stored list reads it, that the programs do not take off.
        const allowing = 'ffffeeeeddddccccbbbbaaaafffffffe0100000002000000';
        const tools: AccessEntryTools = {
            readsByDescriptor: false,
            // As `ls` reads by name: a name that is not there fails the whole read.
            read: files => (files.some(entry => !fs.existsSync(entry.path))
                ? undefined
                : files.map(entry => (entry.path === copyFolder() ? [allowing] : []))),
            write: () => false
        };
        fs.mkdirSync(copyFolder(), { mode: 0o700 });
        accessEntryTools.use = tools;
        try {
            await withTemporaryFolder(async temporary => {
                const run = await saveRecordingCopies(temporary, () => {});
                assertCopiedInTemporaryFolder(run, temporary);
            });
        } finally {
            accessEntryTools.use = undefined;
        }
    });

    // How spawnSync ends a start that fails in each of these ways. Measured here for ENOENT, EACCES and the
    // time limit (an error with that code and no status; SIGTERM at the time limit); a refused process
    // (EAGAIN) cannot be caused here and is written the same way. 'exit' is a program that ran and failed.
    type FailedStart = 'exit' | 'ENOENT' | 'EACCES' | 'EAGAIN' | 'ETIMEDOUT';
    const failedStart = (program: string, how: FailedStart) => (how === 'exit'
        ? { pid: 1, output: [null, '', null], stdout: '', stderr: '', status: 1, signal: null }
        : {
            pid: how === 'ETIMEDOUT' ? 1 : 0,
            output: null,
            stdout: '',
            stderr: '',
            status: null,
            signal: how === 'ETIMEDOUT' ? 'SIGTERM' : null,
            error: Object.assign(new Error(`spawnSync ${program} ${how}`), { code: how, syscall: `spawnSync ${program}`, path: program })
        });
    // The bundled runtime reads entries too (macOS), before Ruby: these tests set it whatever the lock tests use. What
    // is known of it (`runtimeWriteLock.ts`) starts afresh for each arm, as `known` says: a start of it that says nothing
    // until its time limit makes it silent for the rest of the process.
    const bundledRuntime = nativeBinaryPathFor(path.resolve(__dirname, '..', '..'));
    const useBundledRuntime = (t: import('node:test').TestContext): string => {
        assert.ok(bundledRuntime !== null && fs.existsSync(bundledRuntime), 'no runtime is bundled for this platform');
        const [binary, answerWaitMs] = [runtimeWriteLock.binary, runtimeWriteLock.answerWaitMs];
        t.after(() => {
            adoptRuntimeKnowledge({ binary: bundledRuntime, answerWaitMs, everStarted: false, cannotStart: false, silent: false });
            runtimeWriteLock.binary = binary;
        });
        runtimeWriteLock.binary = bundledRuntime;
        return bundledRuntime;
    };
    const knowRuntime = (binary: string, known?: 'silent' | 'refused for now' | 'cannot start') => adoptRuntimeKnowledge({
        binary,
        answerWaitMs: runtimeWriteLock.answerWaitMs,
        everStarted: false,
        cannotStart: known === 'refused for now' || known === 'cannot start',
        ...(known === 'refused for now' ? { retryAfter: Date.now() + 60_000 } : {}),
        silent: known === 'silent'
    });
    // For this test, `fail` says how a start of `program` with `args` fails, or undefined to start it.
    const failStarts = (t: import('node:test').TestContext, fail: (program: string, args: readonly string[], cwd: string | undefined) => FailedStart | undefined) => {
        const childProcess = require('node:child_process') as typeof import('node:child_process');
        const spawn = childProcess.spawnSync;
        t.mock.method(childProcess, 'spawnSync', ((program: string, args: string[], ...rest: unknown[]) => {
            const how = fail(program, args, (rest[0] as { cwd?: string } | undefined)?.cwd);
            return how ? failedStart(program, how) : (spawn as (...all: unknown[]) => unknown)(program, args, ...rest);
        }) as typeof spawn);
    };

    it('makes the copy in the temporary folder when an entry on the copy folder cannot be taken off or a program does not answer, and goes by its mode where none can be started', { skip: process.platform !== 'darwin' }, async t => {
        // How each program's start fails in this arm: `chmod`, `ls` when it reads the copy folder, Ruby, and the
        // bundled runtime, which fails as Ruby does unless the arm says how.
        let fails: { chmod?: FailedStart; lsOfCopyFolder?: FailedStart; ruby?: FailedStart; runtime?: FailedStart; lsTimes?: number } = {};
        let lsOfCopyFolder = 0;
        let runtimeStarts = 0;
        const runtimeAt = useBundledRuntime(t);
        failStarts(t, (program, args, cwd) => {
            if (program === '/bin/chmod') return fails.chmod;
            if (program === '/usr/bin/ruby') return fails.ruby;
            if (program === runtimeAt) {
                runtimeStarts++;
                return 'runtime' in fails ? fails.runtime : fails.ruby;
            }
            // `ls` reads a folder from inside it.
            if (program !== '/bin/ls' || cwd !== fs.realpathSync(copyFolder()) || !args.includes('.')) return undefined;
            lsOfCopyFolder++;
            return fails.lsTimes === undefined || lsOfCopyFolder <= fails.lsTimes ? fails.lsOfCopyFolder : undefined;
        });
        try {
            // `storedLists: false` is as where there is no Ruby: `ls` reads the entries and `chmod` takes them off.
            // 'temporary': an entry was read and not taken off, or a program that started gave no answer, twice.
            // 'storage, not run': no program that reads entries could be started; the mode decides, and one line says so.
            // The retry arm: `ls` is refused a process for the read that would take entries off and for the first
            // read after it, and answers the second. The runtime's arms: a start it makes and ends without an answer is
            // no answer, and one the system does not make for this account is none that can be started; passed over
            // for what is known of it (`known`), it is not started and counts as one that gave no answer. The last arm
            // is the control: every program answers.
            const arms: Array<{ storedLists?: false; fails: typeof fails; known?: 'silent' | 'refused for now' | 'cannot start'; entry?: false; copy: 'temporary' | 'storage' | 'storage, not run' }> = [
                { storedLists: false, fails: { chmod: 'exit' }, copy: 'temporary' },
                { storedLists: false, fails: { chmod: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'storage, not run' },
                { fails: { ruby: 'EACCES', lsOfCopyFolder: 'EACCES' }, copy: 'storage, not run' },
                { fails: { ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'storage, not run' },
                { fails: { ruby: 'EAGAIN', lsOfCopyFolder: 'EAGAIN' }, copy: 'temporary' },
                { fails: { ruby: 'ETIMEDOUT', lsOfCopyFolder: 'ETIMEDOUT' }, copy: 'temporary' },
                { fails: { ruby: 'ENOENT', lsOfCopyFolder: 'EAGAIN' }, copy: 'temporary' },
                { storedLists: false, fails: { lsOfCopyFolder: 'exit' }, copy: 'temporary' },
                { storedLists: false, fails: { lsOfCopyFolder: 'EAGAIN', lsTimes: 2 }, entry: false, copy: 'storage' },
                { fails: { runtime: 'ETIMEDOUT', ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'temporary' },
                { fails: { runtime: 'EAGAIN', ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'temporary' },
                { fails: { runtime: 'EACCES', ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'storage, not run' },
                { known: 'silent', fails: { runtime: 'ENOENT', ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'temporary' },
                { known: 'refused for now', fails: { runtime: 'ENOENT', ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'temporary' },
                { known: 'cannot start', fails: { runtime: 'ENOENT', ruby: 'ENOENT', lsOfCopyFolder: 'ENOENT' }, copy: 'temporary' },
                { storedLists: false, fails: {}, copy: 'storage' }
            ];
            for (const arm of arms) {
                accessEntryTools.storedLists = arm.storedLists;
                fails = arm.fails;
                lsOfCopyFolder = 0;
                runtimeStarts = 0;
                knowRuntime(runtimeAt, arm.known);
                fs.rmSync(copyFolder(), { recursive: true, force: true });
                fs.mkdirSync(copyFolder(), { mode: 0o700 });
                if (arm.entry !== false) execFileSync('/bin/chmod', ['+a', 'everyone allow read,file_inherit', copyFolder()]);
                let copyEntries: Array<string[] | undefined> = [];
                await withTemporaryFolder(async temporary => {
                    const warnings: string[] = [];
                    const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
                    copyEntries = [...run.seenInStorage, ...run.seenInTemporary].map(seen => seen.entries);
                    if (arm.copy === 'temporary') {
                        assertCopiedInTemporaryFolder(run, temporary);
                        assert.equal(warnings.length, 1, warnings.join('\n'));
                        assert.equal(lsEntries(copyFolder()).length, 1, 'the entry that was not taken off stays on the copy folder');
                    } else {
                        assert.equal(run.seenInStorage.length, 1, JSON.stringify(arm));
                        assert.deepEqual(run.seenInStorage[0].bytes, NEW);
                        assert.deepEqual(run.seenInTemporary, []);
                        assert.deepEqual(run.store.files.get(TARGET.path)?.bytes, NEW);
                        assert.deepEqual(warnings, arm.copy === 'storage, not run'
                            ? [`The access entries of ${copyFolder()} could not be read: no program that reads them can be started; its mode decides`]
                            : []);
                    }
                });
                // The copy's own entries are checked where the folder's could be read.
                if (arm.copy !== 'storage, not run') assert.deepEqual(copyEntries, [[]], JSON.stringify(arm));
                if (arm.known) assert.equal(runtimeStarts, 0, JSON.stringify(arm));
            }
        } finally {
            accessEntryTools.storedLists = undefined;
        }
    });

    it('makes the copy in the temporary folder by its owners and modes where no program that reads entries can be started, and not where one does not answer', { skip: process.platform !== 'darwin' }, async t => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        // How each start of `ls`, `chmod`, Ruby and the bundled runtime fails in this arm; `times`: only the first ones.
        let fails: { how?: FailedStart; times?: number } = {};
        let started = 0;
        const runtimeAt = useBundledRuntime(t);
        failStarts(t, program => {
            if (!['/bin/ls', '/bin/chmod', '/usr/bin/ruby', runtimeAt].includes(program)) return undefined;
            started++;
            return fails.times === undefined || started <= fails.times ? fails.how : undefined;
        });
        // 'not run': owners and modes decide, and a line for each folder says so. A program that started and
        // gave no answer twice, or an entry that lets others change the temporary folder, refuses it. The
        // retry arm: the first start is refused a process and the second answers. The last arm is the control.
        const arms = [
            { name: 'not run (ENOENT)', fails: { how: 'ENOENT' }, saved: 'not run' },
            { name: 'not run (EACCES)', fails: { how: 'EACCES' }, saved: 'not run' },
            { name: 'refused a process', fails: { how: 'EAGAIN' }, saved: false },
            { name: 'stopped at the time limit', fails: { how: 'ETIMEDOUT' }, saved: false },
            { name: 'failed', fails: { how: 'exit' }, saved: false },
            { name: 'refused a process once', fails: { how: 'EAGAIN', times: 1 }, saved: true },
            { name: 'an entry that lets others change it', fails: {}, entry: true, saved: false },
            { name: 'control', fails: {}, saved: true }
        ] as const;
        for (const arm of arms) {
            fails = arm.fails;
            started = 0;
            knowRuntime(runtimeAt);
            await withTemporaryFolder(async temporary => {
                const own = path.join(temporary, `sqlite-explorer-copies-${process.geteuid!()}`);
                if ('entry' in arm) execFileSync('/bin/chmod', ['+a', 'everyone allow add_file,delete_child', temporary]);
                if (arm.saved === false) {
                    const store = provider();
                    store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
                    install(store.fs);
                    const generation = await captureWorkspaceFileGeneration(TARGET as never);
                    await assert.rejects(
                        replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storageAt(blocked) as never),
                        /No private copy of the database could be made/,
                        arm.name
                    );
                    assert.deepEqual(fs.readdirSync(temporary), [], arm.name);
                    assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
                    return;
                }
                const warnings: string[] = [];
                const run = await saveRecordingCopies(temporary, message => { warnings.push(message); }, storageAt(blocked));
                assertCopiedInTemporaryFolder(run, temporary);
                assert.equal(run.seenInTemporary[0].directory, own);
                assert.deepEqual(warnings.filter(message => message.includes('could not be read')), arm.saved === 'not run'
                    ? [
                        `The access entries of ${temporary} and the folders above it could not be read: no program that reads them can be started; their owners and modes decide`,
                        `The access entries of ${own} could not be read: no program that reads them can be started; its mode decides`
                    ]
                    : [], `${arm.name}: ${warnings.join('\n')}`);
            });
        }
    });

    it('keeps the copy in the extension storage where no program can read entries', { skip: process.platform !== 'darwin' }, async () => {
        accessEntryTools.use = null;
        try {
            await withTemporaryFolder(async temporary => {
                const warnings: string[] = [];
                const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
                assert.equal(run.seenInStorage.length, 1);
                assert.deepEqual(run.seenInTemporary, []);
                assert.deepEqual(warnings, []);
            });
        } finally {
            accessEntryTools.use = undefined;
        }
    });

    it('refuses a copy folder that is a link and writes nothing through it', { skip: !posix }, async () => {
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-explorer-elsewhere-'));
        try {
            fs.symlinkSync(elsewhere, copyFolder());
            const store = provider();
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            install(store.fs);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            store.operations.length = 0;

            await assert.rejects(
                replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never),
                /not a private folder/
            );
            assert.deepEqual(fs.readdirSync(elsewhere), []);
            assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
            assert.deepEqual(store.siblings(), []);
            assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        } finally {
            fs.rmSync(elsewhere, { recursive: true, force: true });
        }
    });

    it('makes the copy in the folder for this account in the temporary folder, and says so, when a file made in the copy folder has another owner', { skip: !posix }, async t => {
        const nodeFs = require('node:fs') as typeof import('node:fs');
        const lstat = nodeFs.lstatSync;
        t.mock.method(nodeFs, 'lstatSync', ((target: import('node:fs').PathLike, ...rest: unknown[]) => {
            const stats = (lstat as (...args: unknown[]) => import('node:fs').Stats)(target, ...rest);
            if (String(target) === copyFolder()) stats.uid += 1;
            return stats;
        }) as typeof nodeFs.lstatSync);
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
            assertCopiedInTemporaryFolder(run, temporary);
            assert.equal(warnings.length, 1);
            assert.ok(warnings[0].includes(path.basename(run.seenInTemporary[0].directory)), warnings[0]);
        });
    });

    it('makes the copy in the folder for this account in the temporary folder, and says so, when the extension storage cannot take it', async () => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); }, storageAt(blocked));
            assertCopiedInTemporaryFolder(run, temporary);
            assert.equal(warnings.length, 1);
            assert.ok(warnings[0].includes(path.basename(run.seenInTemporary[0].directory)), warnings[0]);
        });
    });

    it('makes the copy in the session\'s runtime folder where the temporary folder is on a volume whose rights a server keeps (Linux)', { skip: process.platform !== 'linux' }, async t => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            // Beside the temporary folder, not in it: a folder under it is on its volume.
            const runtimeFolder = fs.realpathSync.native(fs.mkdtempSync(path.join(path.dirname(temporary), 'sqlite-explorer-runtime-')));
            // withTemporaryFolder puts the session's runtime folder back.
            t.after(() => fs.rmSync(runtimeFolder, { recursive: true, force: true }));
            process.env.XDG_RUNTIME_DIR = runtimeFolder;
            // The control: a temporary folder on an ordinary volume takes the copy, as before.
            assertCopiedInTemporaryFolder(await saveRecordingCopies(temporary, () => {}, storageAt(blocked)), temporary);
            const nodeFs = require('node:fs') as typeof import('node:fs');
            const statfs = nodeFs.statfsSync;
            t.mock.method(nodeFs, 'statfsSync', ((at: fs.PathLike, options?: fs.StatFsOptions) => {
                const stats = statfs(at, options as never);
                // NFS, by its statfs number.
                return String(at) === temporary ? { ...stats, type: 0x6969 } : stats;
            }) as typeof nodeFs.statfsSync);
            assertCopiedInTemporaryFolder(await saveRecordingCopies(runtimeFolder, () => {}, storageAt(blocked)), runtimeFolder);
            // Without a runtime folder, the temporary folder as before: no save is refused for it.
            delete process.env.XDG_RUNTIME_DIR;
            assertCopiedInTemporaryFolder(await saveRecordingCopies(temporary, () => {}, storageAt(blocked)), temporary);
        });
    });

    it('keeps no copy in a copy folder whose list lets another account read what is made in it (Windows)', { skip: process.platform !== 'win32' }, async () => {
        fs.mkdirSync(copyFolder(), { recursive: true });
        const icacls = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
        // Users may read what is made in it, as in a folder shared on the machine.
        execFileSync(icacls, [copyFolder(), '/grant', '*S-1-5-32-545:(OI)(CI)R'], { windowsHide: true });
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
            assertCopiedInTemporaryFolder(run, temporary);
            assert.ok(warnings.some(message => message.includes(path.basename(run.seenInTemporary[0].directory))), warnings.join('\n'));
        });
    });

    it('keeps one complete copy per database in the temporary folder, and says it is there, when the destination write fails', async () => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            const failure = new Error('provider went away');
            let clock = 100;
            const store = provider({
                beforeWrite: written => {
                    if (written !== TARGET.path) return;
                    store.files.set(written, { bytes: new Uint8Array(0), mtime: ++clock });
                    throw failure;
                }
            });
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            install(store.fs);
            const inTemporary = () => fs.readdirSync(temporary)
                .flatMap(name => fs.readdirSync(path.join(temporary, name)).map(file => path.join(temporary, name, file)));
            const messages: Array<{ message: string; kept: string }> = [];
            for (const image of [NEW, new TextEncoder().encode('a newer database image')]) {
                const generation = await captureWorkspaceFileGeneration(TARGET as never);
                const error = await replaceWorkspaceFile(TARGET as never, image, generation, undefined, undefined, storageAt(blocked) as never)
                    .then(() => undefined, (reason: unknown) => reason);
                assert.ok(error instanceof Error);
                assert.equal(error.cause, failure);
                const kept = inTemporary();
                assert.equal(kept.length, 1, 'one copy for the database');
                assert.match(path.basename(kept[0]), /^[0-9a-f]{32}\.db$/);
                assert.deepEqual(new Uint8Array(fs.readFileSync(kept[0])), image);
                if (posix) assert.equal(modeOf(kept[0]), 0o600);
                messages.push({ message: error.message, kept: kept[0] });
            }
            for (const { message, kept } of messages) {
                assert.match(message, /A complete copy was kept as .*[\\/]sqlite-explorer-copies(-\d+)?[\\/][0-9a-f]{32}\.db in the temporary folder, which the system may clear$/);
                assert.ok(message.endsWith(`${path.basename(kept)} in the temporary folder, which the system may clear`), message);
            }
        });
    });

    it('removes the copies of saves stopped half way once they are a day old, and never a kept copy or one a process that still runs made', { skip: !posix }, async () => {
        const store = provider({});
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        fs.mkdirSync(copyFolder(), { recursive: true, mode: 0o700 });
        const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
        const ended = require('node:child_process').spawnSync(process.execPath, ['-e', '0']).pid as number;
        const name = 'ab'.repeat(16);
        const uuid = '0f0e0d0c-0b0a-4908-8706-050403020100';
        const leftover = (leaf: string, when: Date) => {
            fs.writeFileSync(path.join(copyFolder(), leaf), 'left', { mode: 0o600 });
            fs.utimesSync(path.join(copyFolder(), leaf), when, when);
        };
        leftover(`${name}.${uuid}.tmp`, twoDaysAgo);
        leftover(`${name}.${ended}-${uuid}.tmp`, twoDaysAgo);
        leftover(`${name}.${ended}-${uuid.replace('0f', '1f')}.tmp`, new Date());
        leftover(`${name}.${process.ppid}-${uuid}.tmp`, twoDaysAgo);
        leftover(`${name}.db`, twoDaysAgo);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);

        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage('file') as never);

        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(fs.readdirSync(copyFolder()).sort(), [
            `${name}.${ended}-${uuid.replace('0f', '1f')}.tmp`,
            `${name}.${process.ppid}-${uuid}.tmp`,
            `${name}.db`
        ].sort());
    });

    it('removes from the temporary folder the directories made for one save that it stopped half way, once a day old, and keeps one that holds a kept copy', { skip: !posix }, async t => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            // The folder for this account cannot take the copy: it has another owner.
            const nodeFs = require('node:fs') as typeof import('node:fs');
            const lstat = nodeFs.lstatSync;
            const ownFolder = path.join(temporary, `sqlite-explorer-copies-${process.geteuid!()}`);
            t.mock.method(nodeFs, 'lstatSync', ((target: import('node:fs').PathLike, ...rest: unknown[]) => {
                const stats = (lstat as (...args: unknown[]) => import('node:fs').Stats)(target, ...rest);
                if (String(target) === ownFolder) stats.uid += 1;
                return stats;
            }) as typeof nodeFs.lstatSync);
            const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
            const ended = require('node:child_process').spawnSync(process.execPath, ['-e', '0']).pid as number;
            const name = 'cd'.repeat(16);
            const directory = (leaf: string, inside: string) => {
                const at = path.join(temporary, leaf);
                fs.mkdirSync(at, { mode: 0o700 });
                fs.writeFileSync(path.join(at, inside), 'left', { mode: 0o600 });
                fs.utimesSync(path.join(at, inside), twoDaysAgo, twoDaysAgo);
                fs.utimesSync(at, twoDaysAgo, twoDaysAgo);
            };
            directory(`sqlite-explorer-copy-${ended}-abcdef`, `${name}.${ended}-0f0e0d0c-0b0a-4908-8706-050403020100.tmp`);
            directory('sqlite-explorer-copy-oldOne', `${name}.0f0e0d0c-0b0a-4908-8706-050403020100.tmp`);
            directory('sqlite-explorer-copy-keeps', `${name}.db`);
            directory(`sqlite-explorer-copy-${process.ppid}-paused`, `${name}.${process.ppid}-0f0e0d0c-0b0a-4908-8706-050403020100.tmp`);
            const run = await saveRecordingCopies(temporary, () => undefined, storageAt(blocked));
            assert.deepEqual(run.store.files.get(TARGET.path)?.bytes, NEW);
            assert.deepEqual(fs.readdirSync(temporary).filter(leaf => leaf.startsWith('sqlite-explorer-copy-')).sort(),
                ['sqlite-explorer-copy-keeps', `sqlite-explorer-copy-${process.ppid}-paused`].sort());
            assert.deepEqual(fs.readdirSync(path.join(temporary, 'sqlite-explorer-copy-keeps')), [`${name}.db`]);
        });
    });

    it('makes the copy in a directory made for the save when the folder for this account in the temporary folder has another owner', { skip: !posix }, async t => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            const nodeFs = require('node:fs') as typeof import('node:fs');
            const lstat = nodeFs.lstatSync;
            const ownFolder = path.join(temporary, `sqlite-explorer-copies-${process.geteuid!()}`);
            t.mock.method(nodeFs, 'lstatSync', ((target: import('node:fs').PathLike, ...rest: unknown[]) => {
                const stats = (lstat as (...args: unknown[]) => import('node:fs').Stats)(target, ...rest);
                if (String(target) === ownFolder) stats.uid += 1;
                return stats;
            }) as typeof nodeFs.lstatSync);
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); }, storageAt(blocked));
            assertCopiedInTemporaryFolder(run, temporary);
            assert.match(path.basename(run.seenInTemporary[0].directory), /^sqlite-explorer-copy-/);
            assert.deepEqual(fs.readdirSync(temporary), [path.basename(ownFolder)], 'the directory made for the save is removed with its copy');
            assert.equal(warnings.length, 2);
        });
    });

    // As on Windows: no account ids, no modes, and no look at who can rename in the temporary folder.
    const asOnWindows = async <T>(lists: (file: string) => string, body: () => Promise<T>): Promise<T> => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        const geteuid = Object.getOwnPropertyDescriptor(process, 'geteuid')!;
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        Object.defineProperty(process, 'geteuid', { ...geteuid, value: undefined });
        windowsFolderSecurity.reader = { read: paths => ({ account: WINDOWS_ME, lists: paths.map(lists) }) };
        try {
            return await body();
        } finally {
            Object.defineProperty(process, 'platform', platform);
            Object.defineProperty(process, 'geteuid', geteuid);
            windowsFolderSecurity.reader = undefined;
        }
    };
    const ownList = `O:${WINDOWS_ME}D:P(A;;FA;;;${WINDOWS_ME})(A;;FA;;;SY)`;

    it('makes the copy in one folder in the temporary folder where the system has no account ids to name it by', { skip: !posix }, async () => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            const run = await asOnWindows(() => ownList, () => saveRecordingCopies(temporary, () => {}, storageAt(blocked)));
            assertCopiedInTemporaryFolder(run, temporary);
            assert.equal(path.basename(run.seenInTemporary[0].directory), 'sqlite-explorer-copies');
        });
    });

    it('keeps no copy in a folder whose list lets another account read the copy, where the system keeps no modes', { skip: !posix }, async () => {
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            // Users may read what is made in the extension storage's copy folder.
            const run = await asOnWindows(
                file => (file.startsWith(copyFolder()) ? `${ownList}(A;ID;FR;;;BU)` : ownList),
                () => saveRecordingCopies(temporary, message => { warnings.push(message); })
            );
            assertCopiedInTemporaryFolder(run, temporary);
            assert.ok(warnings.some(message => message.includes('sqlite-explorer-copies')), warnings.join('\n'));
        });
    });

    it('fails before the destination is touched when neither the extension storage nor the temporary folder can take the copy', async () => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async () => {
            const store = provider();
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            const besideWrites = installRecordingBesideWrites(store);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            store.operations.length = 0;

            await assert.rejects(
                replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storageAt(blocked) as never),
                (error: Error) => {
                    assert.match(error.message, /^No private copy of the database could be made in .*workspace-save-copies .* or in the temporary folder; the database was not changed\.$/);
                    return true;
                }
            );
            assert.deepEqual(besideWrites, [zerosOf(NEW)]);
            assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
            assert.deepEqual(store.siblings(), []);
            assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        }, { blocked: true });
    });

    it('does not make the copy in a temporary folder that other accounts can rename in', { skip: !posix }, async () => {
        const blocked = path.join(storageFolder, 'not-a-folder');
        fs.writeFileSync(blocked, '');
        await withTemporaryFolder(async temporary => {
            fs.chmodSync(temporary, 0o777);
            const store = provider();
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            install(store.fs);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            store.operations.length = 0;

            await assert.rejects(
                replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storageAt(blocked) as never),
                /No private copy of the database could be made/
            );
            assert.deepEqual(fs.readdirSync(temporary), []);
            assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
            assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        });
    });

    it('takes the copy to the temporary folder when the copy folder reads back wider than owner-only after its mode is set', { skip: !posix }, async t => {
        fs.mkdirSync(copyFolder(), { mode: 0o700 });
        // A filesystem that keeps no modes: every look reports the mode its mount gives, and setting one changes nothing.
        const nodeFs = require('node:fs') as typeof import('node:fs');
        const lstat = nodeFs.lstatSync;
        t.mock.method(nodeFs, 'lstatSync', ((target: import('node:fs').PathLike, ...rest: unknown[]) => {
            const stats = (lstat as (...args: unknown[]) => import('node:fs').Stats)(target, ...rest);
            if (String(target) === copyFolder()) stats.mode = (stats.mode & ~0o777) | 0o755;
            return stats;
        }) as typeof nodeFs.lstatSync);
        t.mock.method(nodeFs, 'chmodSync', () => undefined);
        await withTemporaryFolder(async temporary => {
            const run = await saveRecordingCopies(temporary, () => {});
            assertCopiedInTemporaryFolder(run, temporary);
        });
    });

    it('keeps the copy in the extension storage when the copy folder reads back owner-only', { skip: !posix }, async () => {
        fs.mkdirSync(copyFolder(), { mode: 0o755 });
        fs.chmodSync(copyFolder(), 0o755);
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
            assert.equal(run.seenInStorage.length, 1);
            assert.deepEqual(run.seenInTemporary, []);
            assert.equal(run.seenInStorage[0].mode, 0o600);
            assert.deepEqual(warnings, []);
        });
    });

    for (const withStorage of [true, false]) {
        const label = withStorage ? 'with the extension storage' : 'without it';

        it(`fails when the destination's folder refuses new files (${label})`, async () => {
            const refusal = new Error('NoPermissions: folder');
            const store = provider({ beforeWrite: written => { if (written !== TARGET.path) throw refusal; } });
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            install(store.fs);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            store.operations.length = 0;

            await assert.rejects(
                replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined,
                    (withStorage ? storage() : undefined) as never),
                (error: unknown) => error === refusal
            );
            assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
            assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
            assert.equal(fs.existsSync(copyFolder()), false);
        });

        for (const when of ['before the first write', 'after the first write']) {
            it(`fails when the provider stops answering ${when} (${label})`, async () => {
                const store = provider();
                store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
                let gone = false;
                const lost = () => new Error('Unavailable: connection lost');
                const unless = <T extends unknown[], R>(call: (...args: T) => Promise<R>) =>
                    async (...args: T) => { if (gone) throw lost(); return call(...args); };
                install({
                    stat: unless(store.fs.stat),
                    readFile: unless(store.fs.readFile),
                    writeFile: unless(async (target: Uri, bytes: Uint8Array) => {
                        await store.fs.writeFile(target, bytes);
                        if (when === 'after the first write') gone = true;
                    }),
                    rename: unless(store.fs.rename),
                    delete: unless(store.fs.delete)
                });
                const generation = await captureWorkspaceFileGeneration(TARGET as never);
                if (when === 'before the first write') gone = true;

                const error = await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined,
                    (withStorage ? storage() : undefined) as never).then(() => undefined, (reason: unknown) => reason);

                assert.ok(error instanceof AggregateError, String(error));
                assert.match(error.message, /^Database save failed and temporary cleanup also failed: vscode-vfs:\/\/\/repo\/\.data\.db\./);
                assert.match(String((error.errors[0] as Error).message), when === 'before the first write'
                    ? /connection lost/
                    : /Cannot inspect the database destination/);
                assert.deepEqual(copies(), []);
                assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
            });
        }

        it(`stops a cancelled save after the first write (${label})`, async () => {
            const controller = new AbortController();
            const store = provider({ beforeWrite: written => { if (written !== TARGET.path) controller.abort(); } });
            store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
            install(store.fs);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            store.operations.length = 0;

            await assert.rejects(
                replaceWorkspaceFile(TARGET as never, NEW, generation, controller.signal, undefined,
                    (withStorage ? storage() : undefined) as never),
                (error: unknown) => error === controller.signal.reason
            );
            assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
            assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
            assert.equal(fs.existsSync(copyFolder()), false);
        });

        // [old size, new size, room on the destination's filesystem, emptied bytes stay taken]
        const rooms: Array<[string, number, number, number, boolean]> = [
            ['a larger image that fits only once the old one is emptied', 100, 150, 220, false],
            ['an image larger than the free room and the old one together', 100, 300, 220, false],
            ['an image of the same size where emptying a file frees nothing', 100, 100, 150, true]
        ];
        for (const [what, oldSize, newSize, room, keepsEmptied] of rooms) {
            it(`fails, with the destination intact, for ${what} (${label})`, async () => {
                const store = providerWithRoom(room, keepsEmptied);
                const old = new Uint8Array(oldSize).fill(1);
                store.files.set(TARGET.path, { bytes: old, mtime: 1 });
                install(store.fs);
                const generation = await captureWorkspaceFileGeneration(TARGET as never);
                store.operations.length = 0;

                await assert.rejects(
                    replaceWorkspaceFile(TARGET as never, new Uint8Array(newSize).fill(2), generation, undefined, undefined,
                        (withStorage ? storage() : undefined) as never),
                    /^Error: ENOSPC/
                );
                assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
                assert.deepEqual(store.files.get(TARGET.path)?.bytes, old);
                assert.deepEqual(store.siblings(), []);
                assert.deepEqual(copies(), []);
            });
        }

        it(`saves when the destination's filesystem has room for both (${label})`, async () => {
            const store = providerWithRoom(500, false);
            store.files.set(TARGET.path, { bytes: new Uint8Array(100).fill(1), mtime: 1 });
            install(store.fs);
            const generation = await captureWorkspaceFileGeneration(TARGET as never);
            const image = new Uint8Array(150).fill(2);

            await replaceWorkspaceFile(TARGET as never, image, generation, undefined, undefined,
                (withStorage ? storage() : undefined) as never);

            assert.deepEqual(store.files.get(TARGET.path)?.bytes, image);
            assert.deepEqual(store.siblings(), []);
            assert.deepEqual(copies(), []);
        });
    }

    it('keeps the copy in an owner-only copy folder whose mode cannot be set', { skip: !posix }, async t => {
        fs.mkdirSync(copyFolder(), { mode: 0o700 });
        fs.chmodSync(copyFolder(), 0o700);
        const nodeFs = require('node:fs') as typeof import('node:fs');
        const refused = () => Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        t.mock.method(nodeFs, 'chmodSync', () => { throw refused(); });
        const probe = await nodeFs.promises.open(path.join(storageFolder, 'probe'), 'w');
        const handleType = Object.getPrototypeOf(probe);
        await probe.close();
        t.mock.method(handleType, 'chmod', async () => { throw refused(); });
        let seen = 0;
        const warnings: string[] = [];
        const store = provider({ beforeWrite: written => { if (written === TARGET.path) seen = copies().length; } });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        store.operations.length = 0;

        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, message => {
            warnings.push(message);
        }, storage() as never);

        assert.equal(seen, 1);
        assert.deepEqual(warnings, []);
        assert.deepEqual(store.operations, ['write sibling', 'write destination', 'delete sibling']);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(copies(), []);
    });

    it('makes the copy in the folder for this account in the temporary folder when a wider copy folder cannot be made owner-only', { skip: !posix }, async t => {
        fs.mkdirSync(copyFolder(), { mode: 0o755 });
        fs.chmodSync(copyFolder(), 0o755);
        const nodeFs = require('node:fs') as typeof import('node:fs');
        const chmod = nodeFs.chmodSync;
        t.mock.method(nodeFs, 'chmodSync', ((target: import('node:fs').PathLike, mode: import('node:fs').Mode) => {
            if (String(target) === copyFolder()) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
            return chmod(target, mode);
        }) as typeof nodeFs.chmodSync);
        await withTemporaryFolder(async temporary => {
            const warnings: string[] = [];
            const run = await saveRecordingCopies(temporary, message => { warnings.push(message); });
            assertCopiedInTemporaryFolder(run, temporary);
            assert.equal(warnings.length, 1);
        });
    });

    it('creates a new destination by renaming a sibling copy and leaves the extension storage alone', async () => {
        const store = provider();
        install(store.fs);
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        assert.deepEqual(generation, { exists: false, readLimit: DESTINATION_READ_CAP_BYTES });

        await replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never);

        assert.deepEqual(store.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(store.siblings(), []);
        assert.deepEqual(store.operations, ['write sibling', 'rename overwrite=false']);
        assert.equal(fs.existsSync(copyFolder()), false);
    });

    it('takes the same steps for a provider that declares itself read-only', async () => {
        const refusal = new Error('NoPermissions: read-only file system');
        const store = provider({ beforeWrite: () => { throw refusal; } });
        store.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        install({ ...store.fs, isWritableFileSystem: (scheme: string) => scheme === TARGET.scheme ? false : undefined });
        const generation = await captureWorkspaceFileGeneration(TARGET as never);
        store.operations.length = 0;

        await assert.rejects(
            replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, storage() as never),
            (error: unknown) => error === refusal
        );
        assert.deepEqual(store.operations, ['write sibling', 'delete sibling']);
        assert.deepEqual(store.files.get(TARGET.path)?.bytes, OLD);
        assert.equal(fs.existsSync(copyFolder()), false);
    });
});

// A module as VS Code for the Web runs it: built with the browser's constant,
// so the copy cannot go through Node's fs. `given` answers some of its imports.
function loadForTheWeb<T = typeof import('../../src/atomicWorkspaceWrite')>(name = 'atomicWorkspaceWrite', given: Record<string, unknown> = {}): T {
    const modulePath = path.resolve(__dirname, `../../src/${name}.ts`);
    const code = esbuild.transformSync(fs.readFileSync(modulePath, 'utf8'), {
        loader: 'ts',
        format: 'cjs',
        define: { 'import.meta.env.VSCODE_BROWSER_EXT': 'true' }
    }).code;
    const loaded = new Module(modulePath, module as unknown as Module);
    loaded.filename = modulePath;
    loaded.paths = (Module as unknown as { _nodeModulePaths(dirname: string): string[] })
        ._nodeModulePaths(path.dirname(modulePath));
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (this: Module, request: string) {
        if (request === 'vscode') return mockVscode;
        if (this === loaded && request in given) return given[request];
        return originalRequire.call(this, request);
    } as typeof Module.prototype.require;
    try {
        (loaded as unknown as { _compile(code: string, filename: string): void })._compile(code, modulePath);
    } finally {
        Module.prototype.require = originalRequire;
    }
    return loaded.exports as T;
}

describe('keeping the copy of an existing destination in VS Code for the Web', () => {
    const web = loadForTheWeb();
    let originalFs: unknown;
    beforeEach(() => { originalFs = mockVscode.workspace.fs; });
    afterEach(() => {
        Object.defineProperty(mockVscode.workspace, 'fs', { value: originalFs, writable: true, configurable: true });
    });

    // The extension's storage there: the browser's own (vscode-userdata), or,
    // where an editor keeps it on the remote, a vscode-remote folder.
    const storageOf = (scheme: string, folder: string) => ({
        scheme, authority: '', path: folder, query: '', fragment: '', fsPath: folder,
        toString: () => `${scheme}://${folder}`
    });
    const BROWSER_STORAGE = storageOf('vscode-userdata', '/User/globalStorage/zknpr.sqlite-explorer');
    // The remote holds the destination; the browser holds what is under vscode-userdata.
    const installBoth = (remote: ReturnType<typeof provider>, browser: ReturnType<typeof provider>) => {
        const pick = (target: { scheme: string }) => (target.scheme === 'vscode-userdata' ? browser : remote);
        const besideWrites: Array<{ length: number; onlyZeros: boolean }> = [];
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                stat: (target: Uri) => pick(target).fs.stat(target),
                readFile: (target: Uri) => pick(target).fs.readFile(target),
                writeFile: (target: Uri, bytes: Uint8Array) => {
                    if (pick(target) === remote && target.path.startsWith('/repo/.')) {
                        besideWrites.push({ length: bytes.byteLength, onlyZeros: bytes.every(byte => byte === 0) });
                    }
                    return pick(target).fs.writeFile(target, bytes);
                },
                rename: (from: Uri, to: Uri, options?: { overwrite?: boolean }) => pick(from).fs.rename(from, to, options),
                delete: (target: Uri) => pick(target).fs.delete(target),
                readDirectory: (target: Uri) => pick(target).fs.readDirectory(target)
            },
            writable: true,
            configurable: true
        });
        return besideWrites;
    };
    const zeros = (image: Uint8Array) => ({ length: image.byteLength, onlyZeros: true });
    const full = (image: Uint8Array) => ({ length: image.byteLength, onlyZeros: false });
    const inBrowser = (browser: ReturnType<typeof provider>) => [...browser.files.keys()]
        .filter(key => key.startsWith(`${BROWSER_STORAGE.path}/workspace-save-copies/`));

    it("keeps the copy in the browser's own storage and writes only zeros beside the destination", async () => {
        let seen: Array<Uint8Array | undefined> = [];
        const browser = provider();
        const remote = provider({
            beforeWrite: written => { if (written === TARGET.path) seen = inBrowser(browser).map(key => browser.files.get(key)?.bytes); }
        });
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const besideWrites = installBoth(remote, browser);
        const generation = await web.captureWorkspaceFileGeneration(TARGET as never);
        remote.operations.length = 0;

        await web.replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, BROWSER_STORAGE as never);

        assert.deepEqual(seen, [NEW], 'one complete copy in the browser while the destination is written');
        assert.deepEqual(besideWrites, [zeros(NEW)]);
        assert.deepEqual(remote.operations, ['write sibling', 'write destination', 'delete sibling']);
        assert.deepEqual(remote.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(remote.siblings(), []);
        assert.deepEqual(inBrowser(browser), []);
    });

    it("keeps one complete copy per database in the browser's storage and names it when the destination write fails", async () => {
        const failure = new Error('connection lost while writing');
        let clock = 100;
        const browser = provider();
        const remote = provider({
            beforeWrite: written => {
                if (written !== TARGET.path) return;
                remote.files.set(TARGET.path, { bytes: new Uint8Array(0), mtime: ++clock });
                throw failure;
            }
        });
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const besideWrites = installBoth(remote, browser);
        const NEWER = new TextEncoder().encode('a newer database image');
        for (const image of [NEW, NEWER]) {
            const generation = await web.captureWorkspaceFileGeneration(TARGET as never);
            const error = await web.replaceWorkspaceFile(TARGET as never, image, generation, undefined, undefined, BROWSER_STORAGE as never)
                .then(() => undefined, (reason: unknown) => reason);
            assert.ok(error instanceof Error);
            assert.equal(error.cause, failure);
            const kept = inBrowser(browser);
            assert.equal(kept.length, 1, 'one copy for the database');
            assert.match(kept[0], /\/[0-9a-f]{32}\.db$/);
            assert.ok(error.message.endsWith(`A complete copy was kept as vscode-userdata://${kept[0]}`), error.message);
            assert.deepEqual(browser.files.get(kept[0])?.bytes, image);
            assert.deepEqual(remote.siblings(), []);
        }
        assert.deepEqual(besideWrites, [zeros(NEW), zeros(NEWER)]);
    });

    // Records the notifications shown and the commands run, and answers each notification with `choice`.
    const recordNotifications = (t: import('node:test').TestContext, choice?: string) => {
        const shown: unknown[][] = [];
        const commands: unknown[][] = [];
        t.mock.method(mockVscode.window, 'showWarningMessage', async (...args: unknown[]) => {
            shown.push(args);
            return choice;
        });
        t.mock.method(mockVscode.commands, 'executeCommand', async (...args: unknown[]) => { commands.push(args); });
        return { shown, commands };
    };
    const settled = () => new Promise(resolve => setImmediate(resolve));

    it('offers to open the kept copy when the destination write fails, and only then', async t => {
        const { shown, commands } = recordNotifications(t, 'Open Copy');
        const browser = provider();
        let failing = false;
        const remote = provider({
            beforeWrite: written => {
                if (written !== TARGET.path || !failing) return;
                remote.files.set(TARGET.path, { bytes: new Uint8Array(0), mtime: 50 });
                throw new Error('connection lost while writing');
            }
        });
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        // The control: a save that succeeds shows nothing.
        await web.replaceWorkspaceFile(TARGET as never, NEW, await web.captureWorkspaceFileGeneration(TARGET as never), undefined, undefined, BROWSER_STORAGE as never);
        await settled();
        assert.deepEqual(shown, []);

        failing = true;
        const generation = await web.captureWorkspaceFileGeneration(TARGET as never);
        await assert.rejects(web.replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, BROWSER_STORAGE as never));
        await settled();
        const kept = inBrowser(browser);
        assert.equal(kept.length, 1);
        assert.equal(shown.length, 1);
        assert.equal(shown[0][0], "A complete copy of {0} was kept in the browser's storage.");
        assert.equal(shown[0][1], 'Open Copy');
        assert.equal(commands.length, 1);
        assert.equal(commands[0][0], 'vscode.openWith');
        assert.equal(String(commands[0][1]), `vscode-userdata://${kept[0]}`);
        assert.equal(commands[0][2], 'sqlite-explorer.option');
    });

    it('opens the kept copy of an export as text', async t => {
        const { commands } = recordNotifications(t);
        // Every question and offer is answered with its button.
        t.mock.method(mockVscode.window, 'showWarningMessage', async (...args: unknown[]) => args.at(-1));
        const browser = provider();
        const remote = provider({
            beforeWrite: written => {
                if (written !== TARGET.path) return;
                remote.files.set(TARGET.path, { bytes: new Uint8Array(0), mtime: 50 });
                throw new Error('connection lost while writing');
            }
        });
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        const exporter = loadForTheWeb<typeof import('../../src/tableExporter')>('tableExporter', { './atomicWorkspaceWrite': web });
        exporter.exportCopies.storage = BROWSER_STORAGE as never;
        await assert.rejects(exporter.writeQueryResultFile(TARGET as never, 'id,name'), /^Error: The export could not be written to its destination/);
        await settled();
        const [kept] = inBrowser(browser);
        assert.deepEqual(commands.map(([name, copy, editor]) => [name, String(copy), editor]), [['vscode.openWith', `vscode-userdata://${kept}`, 'default']]);
    });

    it('names the destination in that notification as plain text', async t => {
        const { shown } = recordNotifications(t);
        t.mock.method(mockVscode.l10n, 't', (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])));
        const LINKED = uri('/repo/[data](command:workbench.action.quit).db');
        const browser = provider();
        const remote = provider({
            beforeWrite: written => {
                if (written !== LINKED.path) return;
                remote.files.set(LINKED.path, { bytes: new Uint8Array(0), mtime: 70 });
                throw new Error('connection lost while writing');
            }
        });
        remote.files.set(LINKED.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        await assert.rejects(web.replaceWorkspaceFile(LINKED as never, NEW, await web.captureWorkspaceFileGeneration(LINKED as never), undefined, undefined, BROWSER_STORAGE as never));
        await settled();
        assert.equal(shown.length, 1);
        assert.equal(shown[0][0], "A complete copy of [data]\u200B(command:workbench.action.quit).db was kept in the browser's storage.");
    });

    it('removes copies of saves that never ended once they are a day old, and keeps every other copy', async t => {
        recordNotifications(t);
        const browser = provider();
        const remote = provider();
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        const folder = `${BROWSER_STORAGE.path}/workspace-save-copies`;
        const now = Date.now();
        const unfinished = `${folder}/${'a'.repeat(32)}.${now - 2 * 86_400_000}.0b5e2f6e-1c39-4f39-9d1e-2a3b4c5d6e7f.tmp`;
        const recent = `${folder}/${'b'.repeat(32)}.${now - 60_000}.1c6f3a7f-2d4a-4a4a-8e2f-3b4c5d6e7f80.tmp`;
        const kept = `${folder}/${'c'.repeat(32)}.db`;
        // An old copy a failed save named, with the note beside it, and a note whose copy is gone.
        const named = `${folder}/${'d'.repeat(32)}.${now - 2 * 86_400_000}.2d7f4b80-3e5b-4b5b-9f3a-4c5d6e7f8091.tmp`;
        const orphanNote = `${folder}/${'e'.repeat(32)}.${now - 2 * 86_400_000}.3e8f5c91-4f6c-4c6c-8a4b-5d6e7f809102.tmp.named`;
        for (const file of [unfinished, recent, kept, named, `${named}.named`, orphanNote]) browser.files.set(file, { bytes: NEW, mtime: 0 });

        await web.replaceWorkspaceFile(TARGET as never, NEW, await web.captureWorkspaceFileGeneration(TARGET as never), undefined, undefined, BROWSER_STORAGE as never);

        assert.deepEqual(inBrowser(browser).sort(), [recent, kept, named, `${named}.named`].sort());
        assert.deepEqual(remote.files.get(TARGET.path)?.bytes, NEW);
    });

    it('never removes a copy that a failed save named, in this session or in another', async t => {
        const { shown, commands } = recordNotifications(t);
        const browser = provider({ beforeRename: () => { throw new Error('rename refused'); } });
        const remote = provider({
            beforeWrite: written => {
                if (written !== TARGET.path) return;
                remote.files.set(TARGET.path, { bytes: new Uint8Array(0), mtime: 60 });
                throw new Error('connection lost while writing');
            }
        });
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        const error = await web.replaceWorkspaceFile(TARGET as never, NEW, await web.captureWorkspaceFileGeneration(TARGET as never), undefined, undefined, BROWSER_STORAGE as never)
            .then(() => undefined, (reason: unknown) => reason);
        assert.ok(error instanceof Error);
        const named = inBrowser(browser).filter(key => key.endsWith('.tmp'));
        assert.equal(named.length, 1);
        assert.ok(error.message.endsWith(`A complete copy was kept as vscode-userdata://${named[0]}`), error.message);
        await settled();
        assert.equal(shown.length, 1);
        assert.deepEqual(commands, [], 'a notification closed without its action opens nothing');

        // Two days on, another save of another database: in this session, then in another tab or after a reload.
        const later = Date.now() + 2 * 86_400_000;
        t.mock.method(Date, 'now', () => later);
        for (const [session, OTHER] of [[web, uri('/repo/other.db')], [loadForTheWeb(), uri('/repo/third.db')]] as const) {
            remote.files.set(OTHER.path, { bytes: OLD, mtime: 1 });
            await session.replaceWorkspaceFile(OTHER as never, NEW, await session.captureWorkspaceFileGeneration(OTHER as never), undefined, undefined, BROWSER_STORAGE as never);
            assert.ok(inBrowser(browser).includes(named[0]), session === web ? 'this session' : 'another session');
        }
        assert.deepEqual(inBrowser(browser).sort(), [named[0], `${named[0]}.named`].sort(), 'a note beside the copy says a failed save named it');
    });

    // Holds the remote's write of `target` until `release`, which fails it after emptying the file.
    const holdWrite = (remote: ReturnType<typeof provider>, target: Uri) => {
        const current = mockVscode.workspace.fs as unknown as { writeFile(target: Uri, bytes: Uint8Array): Promise<void> };
        let started = () => {};
        const begun = new Promise<void>(resolve => { started = resolve; });
        let release: (error: Error) => void = () => {};
        const released = new Promise<never>((_, reject) => { release = reject; });
        released.catch(() => {});
        Object.defineProperty(mockVscode.workspace, 'fs', {
            value: {
                ...current,
                writeFile: async (written: Uri, bytes: Uint8Array) => {
                    if (written.scheme !== target.scheme || written.path !== target.path) return current.writeFile(written, bytes);
                    remote.files.set(target.path, { bytes: new Uint8Array(0), mtime: 90 });
                    started();
                    await released;
                }
            },
            writable: true,
            configurable: true
        });
        return { begun, release };
    };

    it('never removes the copy of a save that is still writing, whatever the clock says', async t => {
        recordNotifications(t);
        const browser = provider();
        const remote = provider();
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        const hold = holdWrite(remote, TARGET);
        const saving = web.replaceWorkspaceFile(TARGET as never, NEW, await web.captureWorkspaceFileGeneration(TARGET as never), undefined, undefined, BROWSER_STORAGE as never)
            .then(() => undefined, (reason: unknown) => reason);
        await hold.begun;
        const inFlight = inBrowser(browser);
        assert.equal(inFlight.length, 1);

        // The clock moves two days on (a machine that slept), and this session saves another database.
        const later = Date.now() + 2 * 86_400_000;
        t.mock.method(Date, 'now', () => later);
        const OTHER = uri('/repo/other.db');
        remote.files.set(OTHER.path, { bytes: OLD, mtime: 1 });
        await web.replaceWorkspaceFile(OTHER as never, NEW, await web.captureWorkspaceFileGeneration(OTHER as never), undefined, undefined, BROWSER_STORAGE as never);
        assert.deepEqual(inBrowser(browser), inFlight);

        hold.release(new Error('connection lost while writing'));
        const error = await saving;
        assert.ok(error instanceof Error);
        const kept = inBrowser(browser);
        assert.equal(kept.length, 1);
        assert.match(kept[0], /\/[0-9a-f]{32}\.db$/);
        assert.deepEqual(browser.files.get(kept[0])?.bytes, NEW);
        assert.ok(error.message.endsWith(`A complete copy was kept as vscode-userdata://${kept[0]}`), error.message);
    });

    it('removes, in a later session, the copy that a save which never ended left', async t => {
        recordNotifications(t);
        const browser = provider();
        const remote = provider();
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        installBoth(remote, browser);
        const hold = holdWrite(remote, TARGET);
        // A tab closed while it saved: this save never ends.
        const neverEnding = web.replaceWorkspaceFile(TARGET as never, NEW, await web.captureWorkspaceFileGeneration(TARGET as never), undefined, undefined, BROWSER_STORAGE as never)
            .then(() => undefined, (reason: unknown) => reason);
        await hold.begun;
        assert.equal(inBrowser(browser).length, 1);

        // Another tab, or this one reloaded, two days on.
        const anotherTab = loadForTheWeb();
        const later = Date.now() + 2 * 86_400_000;
        t.mock.method(Date, 'now', () => later);
        const OTHER = uri('/repo/other.db');
        remote.files.set(OTHER.path, { bytes: OLD, mtime: 1 });
        await anotherTab.replaceWorkspaceFile(OTHER as never, NEW, await anotherTab.captureWorkspaceFileGeneration(OTHER as never), undefined, undefined, BROWSER_STORAGE as never);
        assert.deepEqual(inBrowser(browser), []);

        hold.release(new Error('the tab is gone'));
        await neverEnding;
    });

    it("makes the copy beside the destination, and says so, when the browser's storage refuses it", async () => {
        const quota = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
        const browser = provider({ beforeWrite: () => { throw quota; } });
        const remote = provider();
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const besideWrites = installBoth(remote, browser);
        const generation = await web.captureWorkspaceFileGeneration(TARGET as never);
        remote.operations.length = 0;
        const warnings: Array<{ message: string; error: unknown }> = [];

        await web.replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, (message, error) => {
            warnings.push({ message, error });
        }, BROWSER_STORAGE as never);

        assert.deepEqual(remote.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(besideWrites, [zeros(NEW), full(NEW)]);
        assert.deepEqual(remote.siblings(), []);
        assert.deepEqual(inBrowser(browser), []);
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0].error, quota);
        assert.ok(warnings[0].message.includes('vscode-userdata://'), warnings[0].message);
    });

    it('never writes the copy to extension storage that is not the browser\'s own', async () => {
        const remoteStorage = storageOf('vscode-remote', '/home/user/.local/share/editor/User/globalStorage/zknpr.sqlite-explorer');
        const browser = provider();
        const remote = provider();
        remote.files.set(TARGET.path, { bytes: OLD, mtime: 1 });
        const besideWrites = installBoth(remote, browser);
        const generation = await web.captureWorkspaceFileGeneration(TARGET as never);
        remote.operations.length = 0;

        await web.replaceWorkspaceFile(TARGET as never, NEW, generation, undefined, undefined, remoteStorage as never);

        assert.deepEqual(remote.files.get(TARGET.path)?.bytes, NEW);
        assert.deepEqual(besideWrites, [full(NEW)]);
        assert.deepEqual(remote.operations, ['write sibling', 'write destination', 'delete sibling']);
        assert.deepEqual([...remote.files.keys()], [TARGET.path]);
        assert.deepEqual([...browser.files.keys()], []);
    });
});
