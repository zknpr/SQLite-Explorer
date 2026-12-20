import './vscode_mock_setup';

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import esbuild from 'esbuild';
import * as vscode from 'vscode';

import { HostBridge } from '../../src/hostBridge';
import { mockVscode } from './mocks/vscode';

const hostBridgePath = path.resolve(__dirname, '../../src/hostBridge.ts');

/** Load the authored host bridge under the browser build's export-less path alias. */
function loadBrowserHostBridge(): typeof HostBridge {
    const source = fs.readFileSync(hostBridgePath, 'utf8');
    const jsCode = esbuild.transformSync(source, {
        loader: 'ts',
        format: 'cjs',
        define: {
            'import.meta.env.VSCODE_BROWSER_EXT': 'true'
        }
    }).code;
    const scriptModule = new Module(hostBridgePath, module as unknown as Module);
    scriptModule.filename = hostBridgePath;
    scriptModule.paths = (Module as unknown as { _nodeModulePaths(dirname: string): string[] })
        ._nodeModulePaths(path.dirname(hostBridgePath));

    const originalRequire = Module.prototype.require;
    Module.prototype.require = function(request: string) {
        if (request === 'vscode') return mockVscode;
        if (request === 'path') return {};
        return originalRequire.call(this, request);
    };
    try {
        (scriptModule as unknown as { _compile(code: string, filename: string): void })
            ._compile(jsCode, hostBridgePath);
    } finally {
        Module.prototype.require = originalRequire;
    }
    return (scriptModule.exports as { HostBridge: typeof HostBridge }).HostBridge;
}

interface FakeUri {
    scheme: string;
    authority: string;
    path: string;
    query: string;
    fragment: string;
    fsPath: string;
    with: () => FakeUri;
    toString: () => string;
    toJSON: () => string;
}

/**
 * The shared vscode mock's Uri.parse hardcodes a single scheme; containment logic
 * needs real scheme/authority/path decomposition, so this file installs a faithful
 * parser for its duration. fsPath is the raw path (POSIX hosts only), matching
 * the URI-path containment cases exercised below.
 */
function parseUriForTest(value: string): FakeUri {
    const match = /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(value);
    if (!match) throw new Error(`Test URI parser cannot parse: ${value}`);
    const [, scheme = '', authority = '', uriPath = '', query = '', fragment = ''] = match;
    const uri: FakeUri = {
        scheme,
        authority,
        path: uriPath,
        query,
        fragment,
        fsPath: uriPath,
        with: () => uri,
        toString: () => value,
        toJSON: () => value
    };
    return uri;
}

function createBridge(documentUriString: string): HostBridge {
    const document = {
        uri: parseUriForTest(documentUriString),
        documentKey: Promise.resolve('test-key'),
        databaseOperations: {},
        isReadOnlyMode: false
    };
    const provider = {
        webviews: new Map(),
        context: {},
        isReadOnly: false
    };
    return new HostBridge(provider as never, document as never);
}

type MutableWorkspace = {
    getWorkspaceFolder: (uri: unknown) => unknown;
    fs: {
        stat: (uri: unknown) => Promise<{ type?: number; size: number }>;
        readFile: (uri: unknown) => Promise<Uint8Array>;
        readDirectory?: (uri: unknown) => Promise<[string, number][]>;
    };
};

const uriApi = vscode.Uri as unknown as { parse: (value: string) => unknown };
const workspaceApi = vscode.workspace as unknown as MutableWorkspace;

/**
 * Faithful emulation of vscode's getWorkspaceFolder: exact scheme+authority
 * match, then a literal segment-boundary prefix match on the path. Crucially it
 * does NOT collapse dot segments — '..' is an ordinary segment to the real
 * lookup too — so a traversal URI still "matches" its folder. Tests that stub
 * this to a constant are blind to exactly that property, so containment tests
 * must use this matcher instead.
 */
function installWorkspaceFolders(folderUriStrings: string[]) {
    const folders = folderUriStrings.map((value, index) => ({
        uri: parseUriForTest(value),
        name: `ws${index}`,
        index
    }));
    workspaceApi.getWorkspaceFolder = (raw: unknown) => {
        const uri = raw as FakeUri;
        return folders.find(folder => {
            if (folder.uri.scheme !== uri.scheme || folder.uri.authority !== uri.authority) return false;
            const prefix = folder.uri.path.endsWith('/') ? folder.uri.path : folder.uri.path + '/';
            return uri.path === folder.uri.path || uri.path.startsWith(prefix);
        });
    };
}

const FILE_PAYLOAD = new Uint8Array([0xDB, 0x01]);

describe('HostBridge.readWorkspaceFileUri containment', () => {
    const original = {
        platform: process.platform,
        parse: uriApi.parse,
        getWorkspaceFolder: workspaceApi.getWorkspaceFolder,
        stat: workspaceApi.fs.stat,
        readFile: workspaceApi.fs.readFile
    };
    let readUris: string[];

    beforeEach(() => {
        readUris = [];
        uriApi.parse = parseUriForTest;
        workspaceApi.getWorkspaceFolder = () => undefined;
        workspaceApi.fs.stat = async () => ({ type: vscode.FileType.File, size: FILE_PAYLOAD.byteLength });
        workspaceApi.fs.readFile = async (uri: unknown) => {
            readUris.push(String((uri as { toString(): string }).toString()));
            return FILE_PAYLOAD;
        };
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: original.platform });
        uriApi.parse = original.parse;
        workspaceApi.getWorkspaceFolder = original.getWorkspaceFolder;
        workspaceApi.fs.stat = original.stat;
        workspaceApi.fs.readFile = original.readFile;
    });

    it('allows a file: URI inside a workspace folder', async () => {
        // Folder deliberately disjoint from the document directory: the allow
        // decision can only come from the workspace-folder branch.
        installWorkspaceFolders(['file:///home/user/elsewhere']);
        const bridge = createBridge('file:///home/user/data/main.db');

        const result = await bridge.readWorkspaceFileUri('file:///home/user/elsewhere/blob.bin');
        assert.strictEqual(result, FILE_PAYLOAD);
        assert.deepStrictEqual(readUris, ['file:///home/user/elsewhere/blob.bin']);
    });

    for (const [documentDrive, droppedDrive] of [['C', 'c'], ['c', 'C']]) {
        it(`allows a same-directory file when drive case changes from ${documentDrive} to ${droppedDrive}`, async () => {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            // VS Code serializes a drive letter in lowercase even when the
            // original Uri.file().path retains its uppercase spelling.
            const bridge = createBridge(`file:///${documentDrive}:/SQLiteQA/workspace/main.db`);
            const dropped = `file:///${droppedDrive}:/SQLiteQA/workspace/drop.bin`;
            const result = await bridge.readWorkspaceFileUri(dropped);
            assert.deepStrictEqual(result, FILE_PAYLOAD);
            assert.deepStrictEqual(readUris, [dropped]);
        });
    }

    it('normalizes file drive case after the workspace membership lookup', async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const folder = { uri: parseUriForTest('file:///C:/SQLiteQA/assets'), name: 'assets', index: 0 };
        workspaceApi.getWorkspaceFolder = () => folder;
        const bridge = createBridge('file:///D:/databases/main.db');
        const dropped = 'file:///c:/SQLiteQA/assets/drop.bin';
        const result = await bridge.readWorkspaceFileUri(dropped);
        assert.deepStrictEqual(result, FILE_PAYLOAD);
        assert.deepStrictEqual(readUris, [dropped]);
    });

    for (const [document, dropped] of [
        ['file:///C:/SQLiteQA/workspace/main.db', 'file:///D:/SQLiteQA/workspace/drop.bin'],
        ['file:///C:/SQLiteQA/Workspace/main.db', 'file:///c:/SQLiteQA/workspace/drop.bin'],
        ['file://example/C:/workspace/main.db', 'file://example/c:/workspace/drop.bin'],
        ['vscode-vfs://example/C:/workspace/main.db', 'vscode-vfs://example/c:/workspace/drop.bin']
    ]) {
        it(`does not broaden file-drive normalization to ${dropped}`, async () => {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            const bridge = createBridge(document);
            await assert.rejects(bridge.readWorkspaceFileUri(dropped), /Access denied/);
            assert.deepStrictEqual(readUris, []);
        });
    }

    for (const platform of ['linux', 'darwin']) {
        it(`preserves distinct local colon-directory case on ${platform}`, async () => {
            Object.defineProperty(process, 'platform', { value: platform });
            const bridge = createBridge('file:///C:/SQLiteQA/workspace/main.db');
            await assert.rejects(
                bridge.readWorkspaceFileUri('file:///c:/SQLiteQA/workspace/drop.bin'),
                /Access denied/
            );
            assert.deepStrictEqual(readUris, []);
        });
    }

    it('rejects an oversized authorized URI from stat without reading the file', async () => {
        installWorkspaceFolders(['file:///home/user/elsewhere']);
        workspaceApi.fs.stat = async () => ({ size: 16 * 1024 * 1024 + 1 });
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('file:///home/user/elsewhere/oversized.bin'),
            /file too large.*16.*mb/i
        );
        assert.deepStrictEqual(readUris, []);
    });

    it('rejects a file that grows after stat using the post-read size check', async () => {
        installWorkspaceFolders(['file:///home/user/elsewhere']);
        workspaceApi.fs.stat = async () => ({ size: 1 });
        workspaceApi.fs.readFile = async (uri: unknown) => {
            readUris.push(String((uri as { toString(): string }).toString()));
            return new Uint8Array(16 * 1024 * 1024 + 1);
        };
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('file:///home/user/elsewhere/growing.bin'),
            /file too large.*16.*mb/i
        );
        assert.deepStrictEqual(readUris, ['file:///home/user/elsewhere/growing.bin']);
    });

    it('refuses a link that leads to neither a file nor a folder without reading it', async () => {
        installWorkspaceFolders(['file:///home/user/elsewhere']);
        workspaceApi.fs.stat = async () => ({ type: vscode.FileType.SymbolicLink, size: 0 });
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('file:///home/user/elsewhere/linked.bin'),
            /link that does not lead to a file/
        );
        assert.deepStrictEqual(readUris, []);
    });

    it('refuses a local entry that is neither a file nor a folder, and a link to one that reports a size, without reading them', async () => {
        installWorkspaceFolders(['file:///home/user/elsewhere']);
        const bridge = createBridge('file:///home/user/data/main.db');
        const outcomes: string[] = [];
        for (const stat of [{ type: vscode.FileType.Unknown, size: 0 }, { type: vscode.FileType.SymbolicLink, size: 24 }]) {
            workspaceApi.fs.stat = async () => stat;
            outcomes.push(await bridge.readWorkspaceFileUri('file:///home/user/elsewhere/special.bin').then(() => 'read', (error: Error) => error.message));
        }
        assert.deepStrictEqual(readUris, []);
        assert.match(outcomes[0], /it is not a file/);
        assert.match(outcomes[1], /link that does not lead to a file/);
    });

    it('reads a local link to a file and an untyped stat as before', async () => {
        installWorkspaceFolders(['file:///home/user/elsewhere']);
        const bridge = createBridge('file:///home/user/data/main.db');
        for (const stat of [
            { type: vscode.FileType.File | vscode.FileType.SymbolicLink, size: 0 },
            { size: 0 }
        ]) {
            workspaceApi.fs.stat = async () => stat;
            assert.strictEqual(await bridge.readWorkspaceFileUri('file:///home/user/elsewhere/blob.bin'), FILE_PAYLOAD);
        }
        assert.strictEqual(readUris.length, 2);
    });

    it('refuses, without listing or reading, an entry of another provider typed as neither a file nor a folder', async () => {
        installWorkspaceFolders(['vscode-vfs://github/owner/repo']);
        const bridge = createBridge('vscode-vfs://github/owner/repo/main.db');
        let listed = 0;
        // Every folder up to the root lists nothing as a file.
        workspaceApi.fs.readDirectory = async () => { listed++; return []; };
        const outcomes: string[] = [];
        try {
            for (const stat of [
                { type: vscode.FileType.SymbolicLink, size: 24 },
                { type: vscode.FileType.Unknown, size: 0 },
                { size: 0 }
            ]) {
                workspaceApi.fs.stat = async () => stat;
                outcomes.push(await bridge.readWorkspaceFileUri('vscode-vfs://github/owner/repo/blob.bin').then(() => 'read', (error: Error) => error.message));
            }
        } finally {
            delete workspaceApi.fs.readDirectory;
        }
        assert.deepStrictEqual(outcomes, Array(3).fill("'blob.bin' is not a file, so it cannot be read into a cell."));
        assert.deepStrictEqual([readUris.length, listed], [0, 0]);
    });

    it('refuses a remote workspace entry that is neither a file, a folder nor a link without reading it', async () => {
        installWorkspaceFolders(['vscode-remote://ssh-remote+host/home/user/elsewhere']);
        workspaceApi.fs.stat = async () => ({ type: vscode.FileType.Unknown, size: 0 });
        const bridge = createBridge('vscode-remote://ssh-remote+host/home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+host/home/user/elsewhere/special.bin'),
            /it is not a file/
        );
        assert.deepStrictEqual(readUris, []);
    });

    it('refuses a remote workspace link that leads to neither a file nor a folder, whatever size it reports, without reading it', async () => {
        installWorkspaceFolders(['vscode-remote://ssh-remote+host/home/user/elsewhere']);
        const bridge = createBridge('vscode-remote://ssh-remote+host/home/user/data/main.db');
        const outcomes: string[] = [];
        for (const size of [24, 0]) {
            workspaceApi.fs.stat = async () => ({ type: vscode.FileType.SymbolicLink, size });
            outcomes.push(await bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+host/home/user/elsewhere/linked.bin').then(() => 'read', (error: Error) => error.message));
        }
        assert.deepStrictEqual(readUris, []);
        for (const outcome of outcomes) assert.match(outcome, /link that does not lead to a file/);
    });

    it('reads a remote workspace file and an untyped stat as before', async () => {
        installWorkspaceFolders(['vscode-remote://ssh-remote+host/home/user/elsewhere']);
        const bridge = createBridge('vscode-remote://ssh-remote+host/home/user/data/main.db');
        for (const stat of [
            { type: vscode.FileType.File, size: 0 },
            { size: 0 }
        ]) {
            workspaceApi.fs.stat = async () => stat;
            assert.strictEqual(await bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+host/home/user/elsewhere/blob.bin'), FILE_PAYLOAD);
        }
        assert.strictEqual(readUris.length, 2);
    });

    it('allows a non-file URI inside a workspace folder (remote/virtual workspaces)', async () => {
        installWorkspaceFolders(['vscode-vfs://github/owner/repo']);
        const bridge = createBridge('vscode-vfs://github/owner/repo/main.db');

        const result = await bridge.readWorkspaceFileUri('vscode-vfs://github/owner/repo/assets/logo.png');
        assert.strictEqual(result, FILE_PAYLOAD);
        assert.strictEqual(readUris.length, 1);
    });

    it('allows a virtual-workspace URI in the browser build without Node path exports', async () => {
        installWorkspaceFolders(['vscode-vfs://github/owner/repo']);
        const BrowserHostBridge = loadBrowserHostBridge();
        const document = {
            uri: parseUriForTest('vscode-vfs://github/owner/repo/main.db'),
            documentKey: Promise.resolve('test-key'),
            databaseOperations: {},
            isReadOnlyMode: false
        };
        const provider = {
            webviews: new Map(),
            context: {},
            isReadOnly: false
        };
        const bridge = new BrowserHostBridge(provider as never, document as never);

        const result = await bridge.readWorkspaceFileUri(
            'vscode-vfs://github/owner/repo/assets/browser-logo.png'
        );

        assert.strictEqual(result, FILE_PAYLOAD);
        assert.deepStrictEqual(readUris, [
            'vscode-vfs://github/owner/repo/assets/browser-logo.png'
        ]);
    });

    it('rejects file: traversal that getWorkspaceFolder still prefix-matches (F1)', async () => {
        installWorkspaceFolders(['file:///home/user/project']);
        const bridge = createBridge('file:///home/user/project/main.db');
        const escape = 'file:///home/user/project/../../../etc/passwd';

        // Precondition of the attack — and of this test being able to see the
        // bug at all: the folder lookup DOES return the workspace folder for
        // the traversal URI, exactly as VS Code's literal-segment matcher does.
        assert.ok(workspaceApi.getWorkspaceFolder(parseUriForTest(escape)));

        await assert.rejects(bridge.readWorkspaceFileUri(escape), /Access denied/);
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects vscode-remote traversal that getWorkspaceFolder still prefix-matches (F1)', async () => {
        installWorkspaceFolders(['vscode-remote://ssh-remote+box/home/user/project']);
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/project/main.db');
        const escape = 'vscode-remote://ssh-remote+box/home/user/project/../../../etc/shadow';

        assert.ok(workspaceApi.getWorkspaceFolder(parseUriForTest(escape)));

        await assert.rejects(bridge.readWorkspaceFileUri(escape), /Access denied/);
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects vscode-vfs traversal into a sibling repository (F1)', async () => {
        installWorkspaceFolders(['vscode-vfs://github/owner/repo']);
        const bridge = createBridge('vscode-vfs://github/owner/repo/main.db');
        const escape = 'vscode-vfs://github/owner/repo/../../other/private-repo/secrets.env';

        assert.ok(workspaceApi.getWorkspaceFolder(parseUriForTest(escape)));

        await assert.rejects(bridge.readWorkspaceFileUri(escape), /Access denied/);
        assert.strictEqual(readUris.length, 0);
    });

    it('still allows a workspace candidate whose dot segments resolve inside the folder', async () => {
        installWorkspaceFolders(['file:///home/user/project']);
        const bridge = createBridge('file:///home/user/data/main.db');

        const result = await bridge.readWorkspaceFileUri('file:///home/user/project/sub/../assets/logo.png');
        assert.strictEqual(result, FILE_PAYLOAD);
        assert.deepStrictEqual(readUris, ['file:///home/user/project/sub/../assets/logo.png']);
    });

    it('rejects backslash traversal through a Windows-remote workspace folder (F2)', async () => {
        installWorkspaceFolders(['vscode-remote://ssh-remote+winbox/c:/proj']);
        const bridge = createBridge('vscode-remote://ssh-remote+winbox/c:/proj/main.db');
        // posix.resolve treats '\' as an ordinary character, but a Windows-backed
        // remote provider treats it as a separator: the path escapes c:/proj.
        const escape = 'vscode-remote://ssh-remote+winbox/c:/proj/..\\..\\Windows\\win.ini';

        assert.ok(workspaceApi.getWorkspaceFolder(parseUriForTest(escape)));

        await assert.rejects(bridge.readWorkspaceFileUri(escape), /Access denied/);
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects backslash traversal against a Windows-remote document directory (F2)', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+winbox/c:/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+winbox/c:/data/..\\..\\Users\\me\\.ssh\\id_rsa'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('allows a file: URI inside the document directory without a workspace', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        const result = await bridge.readWorkspaceFileUri('file:///home/user/data/sub/blob.bin');
        assert.strictEqual(result, FILE_PAYLOAD);
        assert.strictEqual(readUris.length, 1);
    });

    it('rejects a file: URI outside workspace and document directory', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('file:///etc/passwd'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects file: path traversal escaping the document directory', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('file:///home/user/data/../../../etc/passwd'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects file: prefix spoofing of the document directory', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('file:///home/user/data-evil/blob.bin'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects vscode-userdata: URIs (settings.json disclosure)', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-userdata:/User/settings.json'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects the extension\'s own virtual scheme outright', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('sqlite-explorer://other.db%20%3Cabc123%3E/cell/users/1/secret'),
            /Cannot read from scheme "sqlite-explorer"/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('still blocks http, https and data schemes', async () => {
        const bridge = createBridge('file:///home/user/data/main.db');

        for (const target of ['http://evil.example/x', 'https://evil.example/x', 'data:text/plain,x']) {
            await assert.rejects(
                bridge.readWorkspaceFileUri(target),
                /Cannot read from scheme/
            );
        }
        assert.strictEqual(readUris.length, 0);
    });

    it('allows remote explorer drags inside the remote document directory', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/data/main.db');

        const result = await bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+box/home/user/data/img.png');
        assert.strictEqual(result, FILE_PAYLOAD);
        assert.strictEqual(readUris.length, 1);
    });

    it('rejects remote URIs outside the remote document directory', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+box/etc/passwd'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects a matching path on a different remote authority', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+other/home/user/data/img.png'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects a matching path on a different scheme than the document', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-test://ssh-remote+box/home/user/data/img.png'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects virtual-path traversal escaping the remote document directory', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+box/home/user/data/../../../etc/shadow'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });

    it('rejects virtual-path prefix spoofing of the remote document directory', async () => {
        const bridge = createBridge('vscode-remote://ssh-remote+box/home/user/data/main.db');

        await assert.rejects(
            bridge.readWorkspaceFileUri('vscode-remote://ssh-remote+box/home/user/data-evil/img.png'),
            /Access denied/
        );
        assert.strictEqual(readUris.length, 0);
    });
});

describe('HostBridge history-replay surface removal', () => {
    // webviewMessageHandler dispatches any function-valued property by name, so the
    // security property is that these names are not functions on the bridge at all.
    it('exposes no applyEdits/undo/redo/commit/rollback methods over RPC', () => {
        const bridge = createBridge('file:///home/user/data/main.db') as unknown as Record<string, unknown>;

        for (const method of ['applyEdits', 'undo', 'redo', 'commit', 'rollback']) {
            assert.notStrictEqual(
                typeof bridge[method],
                'function',
                `HostBridge.${method} must not be RPC-dispatchable`
            );
        }
        // Sanity: the intentional undo entry points are still present.
        assert.strictEqual(typeof bridge['triggerUndo'], 'function');
        assert.strictEqual(typeof bridge['triggerRedo'], 'function');
    });
});
